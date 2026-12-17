import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { on } from "node:events";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import { build } from "esbuild";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Log, LogLevel, Miniflare, Response } from "miniflare";

const origin = "https://line.example.invalid";
const team = "example.cloudflareaccess.com";
const audience = "test-line";
const signingSecret = randomBytes(32).toString("hex");

async function startRoom(handler) {
  const { outputFiles } = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: ["../src/worker.ts"],
    bundle: true,
    write: false,
    format: "esm",
    logLevel: "silent",
    external: ["cloudflare:workers"],
  });
  return new Miniflare({
    cf: false,
    enableDevRegistry: false,
    log: new Log(LogLevel.NONE),
    workers: [{
      config: {
        name: "room-test",
        compatibilityDate: "2026-11-18",
        manifest: {
          mainModule: "fixture.mjs",
          modules: { "fixture.mjs": { type: "esm", contents: outputFiles[0].text } },
        },
        exports: { PhoneRoom: { type: "durable-object", storage: "sqlite" } },
        env: {
          LINE: { type: "durable-object", worker: "room-test", exportName: "PhoneRoom" },
          REALTIME_SFU_APP_ID: { type: "text", value: "test-app" },
          REALTIME_SFU_BEARER_TOKEN: { type: "text", value: "example-only" },
          CF_ACCESS_TEAM_DOMAIN: { type: "text", value: team },
          CF_ACCESS_AUD: { type: "text", value: audience },
          SIP_CONFIG_ID: { type: "text", value: "test-config" },
          SIP_SIGNING_SECRET: { type: "text", value: signingSecret },
        },
      },
      dev: { outboundService: { type: "fetcher", handler } },
    }],
  });
}

test("an operator takes two calls on one microphone and leaving ends the second", { timeout: 10_000 }, async (context) => {
  const pending = new Map();
  let unexpected = false;
  function expectSfu(method, path, body, status, reply) {
    const url = `https://rtc.live.cloudflare.com/v1/apps/test-app${path}`;
    pending.set(`${method} ${url}`, { body, status, reply });
  }

  function expectClose(sessionId, mid) {
    const tracks = [{ mid }];
    expectSfu("PUT", `/sessions/${sessionId}/tracks/close`, { tracks, force: true }, 200, { tracks });
  }

  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = [{ ...await exportJWK(publicKey), kid: "test", alg: "RS256" }];
  const runtime = await startRoom(async (request) => {
    if (request.url === `https://${team}/cdn-cgi/access/certs`) return Response.json({ keys });
    const key = `${request.method} ${request.url}`;
    const expected = pending.get(key);
    const text = await request.text();
    if (!expected || !isDeepStrictEqual(text ? JSON.parse(text) : undefined, expected.body)) {
      unexpected = true;
      return Response.json({ errorCode: "invalid_params" }, { status: 400 });
    }
    pending.delete(key);
    return Response.json(expected.reply, { status: expected.status });
  });
  context.after(() => runtime.dispose());

  const headers = { Upgrade: "websocket", Origin: origin };
  const anonymous = await runtime.dispatchFetch(`${origin}/api/line`, { headers });
  assert.equal(anonymous.status, 403);
  const unsigned = await runtime.dispatchFetch(`${origin}/webhooks/sip`, { method: "POST", body: "{}" });
  assert.equal(unsigned.status, 401);
  const identity = await new SignJWT({ type: "app" }).setProtectedHeader({ alg: "RS256", kid: "test" })
    .setSubject("operator").setIssuer(`https://${team}`).setAudience(audience).setExpirationTime("5m").sign(privateKey);
  const join = await runtime.dispatchFetch(`${origin}/api/line`, {
    headers: { ...headers, "Cf-Access-Jwt-Assertion": identity },
  });
  assert.equal(join.status, 101);
  const socket = join.webSocket;
  const messages = on(socket, "message", { signal: context.signal });
  socket.accept();

  async function receive(expected) {
    const { value: [event] } = await messages.next();
    assert.ok(!unexpected, `Unexpected SFU request while waiting for ${expected.type}`);
    assert.ok(isDeepStrictEqual(JSON.parse(event.data), expected),
      `Expected ${expected.type} message with ${pending.size} SFU requests still pending`);
  }

  async function signal(message, expected) {
    socket.send(JSON.stringify(message));
    await receive(expected);
    assert.equal(pending.size, 0, `Missing SFU request for ${message.type}`);
  }

  async function webhook(type, callId) {
    const id = `${type}:${callId}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({ type, callId, id, appId: "test-app", sipConfigId: "test-config" });
    const digest = createHmac("sha256", signingSecret).update(`${id}.${timestamp}.${body}`).digest("hex");
    const result = await runtime.dispatchFetch(`${origin}/webhooks/sip`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Webhook-Id": id,
        "Webhook-Timestamp": timestamp, "Webhook-Signature": `v1=${digest}` },
      body,
    });
    assert.equal(result.status, 204);
  }

  async function checkCleanup() {
    await context.waitFor(() => assert.equal(pending.size, 0, "Missing SFU cleanup request"));
    assert.ok(!unexpected, "Unexpected SFU cleanup request");
  }

  async function takeCall(callId) {
    const callsIngress = { sessionId: `phone-${callId}`, trackName: "caller" };
    const connected = { callId, status: "SIP_CALL_STATUS_CONNECTED", callsIngress };
    const sessionId = `receiver-${callId}`;
    expectSfu("POST", `/sip/calls/${callId}/accept`, {
      initialMixConfig: { inputs: [{ sessionId: "sender", trackName: "mic" }] },
    }, 200, connected);
    await webhook("sip.incoming_call", callId);
    await receive({ type: "call", callId });

    expectSfu("POST", "/sessions/new", undefined, 201, { sessionId });
    expectSfu("POST", `/sessions/${sessionId}/tracks/new`, {
      tracks: [{ location: "remote", ...callsIngress }],
    }, 200, {
      tracks: [{ ...callsIngress, mid: "7" }],
      sessionDescription: { type: "offer", sdp: "caller-offer" },
      requiresImmediateRenegotiation: true,
    });
    await signal({ type: "subscribe", callId }, { type: "offer", sdp: "caller-offer" });
    expectSfu("PUT", `/sessions/${sessionId}/renegotiate`, {
      sessionDescription: { type: "answer", sdp: "caller-answer" },
    }, 200, {});
    await signal({ type: "answer", callId, sdp: "caller-answer" }, { type: "subscribed" });
    expectClose(sessionId, "7");
    return connected;
  }

  expectSfu("POST", "/sessions/new", undefined, 201, { sessionId: "sender" });
  expectSfu("POST", "/sessions/sender/tracks/new", {
    tracks: [{ location: "local", mid: "0", trackName: "mic" }],
    sessionDescription: { type: "offer", sdp: "mic-offer" },
  }, 200, {
    tracks: [{ mid: "0", trackName: "mic" }],
    sessionDescription: { type: "answer", sdp: "mic-answer" },
    requiresImmediateRenegotiation: false,
  });
  await signal({ type: "publish", mid: "0", sdp: "mic-offer" }, { type: "published", sdp: "mic-answer" });
  await signal({ type: "ready" }, { type: "ready", callId: null });

  const first = await takeCall("1".repeat(64));
  await webhook("sip.call_ended", first.callId);
  await receive({ type: "call", callId: null });
  await checkCleanup();

  const second = await takeCall("2".repeat(64));
  expectSfu("GET", `/sip/calls/${second.callId}`, undefined, 200, second);
  expectSfu("POST", `/sip/calls/${second.callId}/terminate`, { reason: "agent_hangup" }, 200, {
    callId: second.callId, status: "SIP_CALL_STATUS_TERMINATED",
  });
  expectClose("sender", "0");
  socket.close(1000);
  await checkCleanup();
});
