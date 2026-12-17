import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { authorizeOperator, verifyWebhook } from "../src/access";

const origin = "https://room.example.invalid";
const access = { CF_ACCESS_TEAM_DOMAIN: "example.cloudflareaccess.com", CF_ACCESS_AUD: "phone-room" };
const issuer = `https://${access.CF_ACCESS_TEAM_DOMAIN}`;

function operator(token: string, target = origin) {
  return new Request(`${target}/operator`, {
    method: "POST",
    headers: { Origin: target, "Cf-Access-Jwt-Assertion": token },
  });
}

test("only signed Access application tokens for this team, audience and user authorize an operator", async (context) => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const publicJwk = { ...await exportJWK(publicKey), kid: "test", alg: "RS256" };
  const requests: string[] = [];
  context.mock.method(globalThis, "fetch", async (input: unknown) => {
    requests.push(String(input));
    return Response.json({ keys: [publicJwk] });
  });
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: issuer, aud: [access.CF_ACCESS_AUD], exp: now + 600, type: "app", sub: "operator" };
  function sign(changes: Record<string, unknown> = {}, key = privateKey) {
    return new SignJWT({ ...claims, ...changes }).setProtectedHeader({ alg: "RS256", kid: "test" }).sign(key);
  }

  const token = await sign();
  assert.equal(await authorizeOperator(operator(token), access), true);
  assert.equal(await authorizeOperator(operator(token), { ...access, CF_ACCESS_TEAM_DOMAIN: `${issuer}/` }), true);
  for (const change of [
    { iss: "https://another.cloudflareaccess.com" }, { aud: ["other-room"] }, { exp: now - 10 },
    { exp: undefined }, { nbf: now + 600 }, { type: "org" }, { sub: undefined }, { sub: " " },
    { sub: "", common_name: "service" },
  ]) {
    assert.equal(await authorizeOperator(operator(await sign(change)), access), false);
  }
  const other = await generateKeyPair("RS256");
  assert.equal(await authorizeOperator(operator(await sign({}, other.privateKey)), access), false);
  assert.deepEqual(requests, [`${issuer}/cdn-cgi/access/certs`]);

  for (const target of ["http://room.example.invalid", "https://localhost", "https://127.0.0.1"]) {
    assert.equal(await authorizeOperator(operator(token, target), access), false);
  }
  const browser = operator(token);
  browser.headers.delete("Origin");
  assert.equal(await authorizeOperator(browser, access), false);
  browser.headers.set("Origin", `${origin}:8443`);
  assert.equal(await authorizeOperator(browser, access), false);
  browser.headers.set("Origin", origin);
  browser.headers.set("Sec-Fetch-Site", "cross-site");
  assert.equal(await authorizeOperator(browser, access), false);
});

test("missing assertions, invalid configuration and unavailable key sets fail closed", async (context) => {
  let fetches = 0;
  context.mock.method(globalThis, "fetch", async () => {
    fetches++;
    throw new Error("offline");
  });
  const anonymous = new Request(origin, { headers: { Origin: origin, "Cf-Access-Authenticated-User-Email": "test@example.invalid" } });
  assert.equal(await authorizeOperator(anonymous, access), false);
  assert.equal(await authorizeOperator(operator("invalid"), access), false);
  const { privateKey } = await generateKeyPair("RS256");
  const token = await new SignJWT({ sub: "operator" }).setProtectedHeader({ alg: "RS256" }).sign(privateKey);
  for (const domain of ["", "localhost", "http://sample.cloudflareaccess.com", `${issuer}/other`, "example.cloudflareaccess.com.invalid"]) {
    assert.equal(await authorizeOperator(operator(token), { ...access, CF_ACCESS_TEAM_DOMAIN: domain }), false);
  }
  assert.equal(await authorizeOperator(operator(token), { ...access, CF_ACCESS_AUD: "" }), false);
  assert.equal(fetches, 0);
  const offline = { ...access, CF_ACCESS_TEAM_DOMAIN: "offline.cloudflareaccess.com" };
  assert.equal(await authorizeOperator(operator(token), offline), false);
  assert.equal(fetches, 1);
});

const sip = {
  REALTIME_SFU_APP_ID: "test-app",
  SIP_CONFIG_ID: "test-config",
  SIP_SIGNING_SECRET: randomBytes(32).toString("hex"),
};
const callId = "0123456789abcdef".repeat(4);
const incoming = {
  type: "sip.incoming_call", id: `sip.incoming_call:${callId}`, callId,
  appId: sip.REALTIME_SFU_APP_ID, sipConfigId: sip.SIP_CONFIG_ID,
};
const webhookUrl = `${origin}/webhook`;

function signedHeaders(
  raw: string,
  id = incoming.id,
  timestamp = String(Math.floor(Date.now() / 1000)),
  key: string | Uint8Array = sip.SIP_SIGNING_SECRET,
) {
  const digest = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(raw).digest("hex");
  return new Headers({
    "Content-Type": "application/json",
    "Webhook-Id": id,
    "Webhook-Timestamp": timestamp,
    "Webhook-Signature": `v1=${digest}`,
  });
}

function webhook(raw: string, headers = signedHeaders(raw)) {
  return new Request(webhookUrl, { method: "POST", headers, body: raw });
}

test("each SIP event uses the original UTF-8 bytes and returns just type, id and callId", async () => {
  for (const type of ["sip.incoming_call", "sip.call_connected", "sip.call_ended"]) {
    const id = `${type}:${callId}`;
    const event = { ...incoming, type, id, destination: "ignored", extra: "café" };
    const raw = `${JSON.stringify(event, null, 2)}\r\n`;
    const headers = signedHeaders(raw, id);
    assert.deepEqual(await verifyWebhook(webhook(raw, headers), sip), { type, id, callId });
    assert.equal(await verifyWebhook(webhook(JSON.stringify(event), headers), sip), null);
  }
});

test("signature requires the exact header formats and the 64 lowercase hex characters as text", async () => {
  const raw = JSON.stringify(incoming);
  const decoded = Buffer.from(sip.SIP_SIGNING_SECRET, "hex");
  assert.equal(await verifyWebhook(webhook(raw, signedHeaders(raw, undefined, undefined, decoded)), sip), null);
  for (const secret of [sip.SIP_SIGNING_SECRET.slice(1), `A${sip.SIP_SIGNING_SECRET.slice(1)}`]) {
    const headers = signedHeaders(raw, undefined, undefined, secret);
    assert.equal(await verifyWebhook(webhook(raw, headers), { ...sip, SIP_SIGNING_SECRET: secret }), null);
  }
  for (const name of ["Webhook-Id", "Webhook-Timestamp", "Webhook-Signature"]) {
    const headers = signedHeaders(raw);
    headers.delete(name);
    assert.equal(await verifyWebhook(webhook(raw, headers), sip), null);
  }
  const signature = signedHeaders(raw).get("Webhook-Signature")!;
  for (const invalid of [signature.slice(3), signature.replace("v1=", "v2="), `v1=${signature.slice(3).toUpperCase()}`]) {
    const headers = signedHeaders(raw);
    headers.set("Webhook-Signature", invalid);
    assert.equal(await verifyWebhook(webhook(raw, headers), sip), null);
  }
});

test("timestamps must be integer seconds within five minutes in either direction", async (context) => {
  const now = Math.floor(Date.now() / 1000);
  context.mock.timers.enable({ apis: ["Date"], now: now * 1000 });
  const raw = JSON.stringify(incoming);
  for (const timestamp of [now - 300, now + 300]) {
    const headers = signedHeaders(raw, incoming.id, String(timestamp));
    assert.ok(await verifyWebhook(webhook(raw, headers), sip));
  }
  for (const timestamp of [now - 301, now + 301, `${now}.0`, now * 1000]) {
    const headers = signedHeaders(raw, incoming.id, String(timestamp));
    assert.equal(await verifyWebhook(webhook(raw, headers), sip), null);
  }
});

test("even signed payloads must match the event id, type, app, line and lowercase call id", async () => {
  for (const change of [
    { id: "another-event" }, { type: "other" }, { appId: "other" }, { sipConfigId: "other" },
    { callId: callId.toUpperCase() }, { callId: callId.slice(1) }, { callId: [callId] },
  ]) {
    assert.equal(await verifyWebhook(webhook(JSON.stringify({ ...incoming, ...change })), sip), null);
  }
  for (const raw of ["{", "null", "[]"]) assert.equal(await verifyWebhook(webhook(raw), sip), null);
});

test("the 16 KiB cap applies across stream chunks without trusting Content-Length", async () => {
  const limit = 16 * 1024;
  const raw = JSON.stringify(incoming).padEnd(limit, " ");
  assert.ok(await verifyWebhook(webhook(raw), sip));
  const oversized = `${raw} `;
  for (const length of [null, "1"]) {
    const headers = signedHeaders(oversized);
    if (length) headers.set("Content-Length", length);
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(raw));
        controller.enqueue(Uint8Array.of(32));
      },
      cancel() { cancelled = true; },
    });
    const init = { method: "POST", headers, body, duplex: "half" };
    assert.equal(await verifyWebhook(new Request(webhookUrl, init), sip), null);
    assert.equal(cancelled, true);
  }
  const headers = signedHeaders(raw);
  headers.set("Content-Length", String(limit + 1));
  const request = webhook(raw, headers);
  assert.equal(await verifyWebhook(request, sip), null);
  assert.equal(request.bodyUsed, false);
});
