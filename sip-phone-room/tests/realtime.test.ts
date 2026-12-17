import assert from "node:assert/strict";
import { test } from "node:test";
import { Realtime, SfuError, type Track } from "../src/realtime";

const base = "https://rtc.live.cloudflare.com/v1/apps/example%2Fapp";
const mic: Track = { sessionId: "sender", trackName: "mic" };
const ingress: Track = { sessionId: "phone", trackName: "caller" };
const callId = "call/one";
const pending = { callId, status: "SIP_CALL_STATUS_PENDING" };
const accepted = { callId, status: "SIP_CALL_STATUS_ACCEPTED" };
const connected = { callId, status: "SIP_CALL_STATUS_CONNECTED", callsIngress: ingress };
const terminated = { callId, status: "SIP_CALL_STATUS_TERMINATED" };

function mock(...replies: unknown[]) {
  const requests: unknown[][] = [];
  const api = new Realtime("example/app", "private_fixture", async (url, init) => {
    assert.ok(url.startsWith(`${base}/`));
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("Authorization"), "Bearer private_fixture");
    const request: unknown[] = [init.method, url.slice(base.length)];
    if (init.body !== undefined) {
      assert.equal(headers.get("Content-Type"), "application/json");
      assert.equal(typeof init.body, "string");
      request.push(JSON.parse(String(init.body)));
    }
    requests.push(request);
    const reply = replies.shift();
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { api, requests };
}

async function fails(operation: Promise<unknown>, status: number, code = "invalid_response") {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof SfuError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(`${error.stack} ${JSON.stringify(error)}`, /private_fixture|private_sdp/);
    return true;
  });
}

const publication = {
  tracks: [{ mid: "0", trackName: "mic" }],
  requiresImmediateRenegotiation: false,
  sessionDescription: { type: "answer", sdp: "send-answer\r\n" },
};
const subscription = {
  tracks: [{ mid: "7", ...ingress }],
  requiresImmediateRenegotiation: true,
  sessionDescription: { type: "offer", sdp: "receive-offer" },
};

test("publish and subscribe negotiate separate sessions and keep each connection's mid", async () => {
  const { api, requests } = mock(
    Response.json({ sessionId: "sender" }, { status: 201 }), publication,
    { sessionId: "receiver/id" }, subscription, {}, { tracks: [{ mid: "7" }] },
  );
  assert.deepEqual(await api.publish("send-offer", "0"), {
    sessionId: "sender", mid: "0", sdp: "send-answer\r\n",
  });
  const source = { ...ingress, mid: "ignored", sdp: "private_sdp" };
  const received = await api.subscribe(source);
  assert.deepEqual(received, { sessionId: "receiver/id", mid: "7", sdp: "receive-offer" });
  await api.answer(received.sessionId, "receive-answer");
  await api.close(received.sessionId, received.mid);
  assert.deepEqual(requests, [
    ["POST", "/sessions/new"],
    ["POST", "/sessions/sender/tracks/new", {
      tracks: [{ location: "local", trackName: "mic", mid: "0" }],
      sessionDescription: { type: "offer", sdp: "send-offer" },
    }],
    ["POST", "/sessions/new"],
    ["POST", "/sessions/receiver%2Fid/tracks/new", { tracks: [{ location: "remote", ...ingress }] }],
    ["PUT", "/sessions/receiver%2Fid/renegotiate", {
      sessionDescription: { type: "answer", sdp: "receive-answer" },
    }],
    ["PUT", "/sessions/receiver%2Fid/tracks/close", { tracks: [{ mid: "7" }], force: true }],
  ]);
});

test("media needs a session, the correct SDP direction and one matching track", async () => {
  const created = { sessionId: "new" };
  const missing = mock(Response.json({ sessionId: " " }, { status: 201 }));
  await fails(missing.api.publish("private_sdp", "0"), 201);
  assert.equal(missing.requests.length, 1);
  const reused = mock({ sessionId: ingress.sessionId }, subscription);
  await fails(reused.api.subscribe(ingress), 200);
  assert.deepEqual(reused.requests, [["POST", "/sessions/new"]]);
  for (const change of [
    { sessionDescription: subscription.sessionDescription },
    { sessionDescription: { type: "answer", sdp: " " } },
    { tracks: [{ mid: "1" }] }, { tracks: [] }, { tracks: [{ mid: "0", trackName: "other" }] },
    { tracks: [{ mid: "0" }, { mid: "0" }] },
  ]) {
    await fails(mock(created, { ...publication, ...change }).api.publish("private_sdp", "0"), 200);
  }
  for (const change of [
    { sessionDescription: publication.sessionDescription }, { requiresImmediateRenegotiation: false },
    { tracks: [{ mid: "" }] }, { tracks: [{ mid: "7", sessionId: "another" }] },
  ]) {
    await fails(mock(created, { ...subscription, ...change }).api.subscribe(ingress), 200);
  }
});

test("top-level and individual errors override otherwise successful SFU responses", async () => {
  const created = { sessionId: "new" };
  await fails(mock({ ...created, errorCode: "backend_error" }).api.subscribe(ingress), 200, "backend_error");
  const failed = { mid: "7", errorCode: "empty_track_error", errorDescription: "private_sdp" };
  await fails(mock(created, { ...subscription, tracks: [failed] }).api.subscribe(ingress), 200, "empty_track_error");
  await fails(mock({ errorDescription: "private_sdp" }).api.answer("new", "answer"), 200, "upstream_error");
});

test("force close requires confirmation for exactly the requested mid, including already closed", async () => {
  const absent = { mid: "0", errorCode: "close_track_error" };
  await mock({ tracks: [absent] }).api.close("sender", "0");
  for (const reply of [{}, { tracks: [] }, { tracks: [{ ...absent, mid: "1" }] }, { tracks: [absent, absent] }]) {
    await fails(mock(reply).api.close("sender", "0"), 200);
  }
  await fails(mock(absent).api.close("sender", "0"), 200, "close_track_error");
  const failed = { tracks: [{ mid: "0", errorCode: "internal_error" }] };
  await fails(mock(failed).api.close("sender", "0"), 200, "internal_error");
});

test("SIP control sends only documented fields and returns only status and ingress", async () => {
  const state = { ...connected, sipFrom: "private_fixture", callsIngress: { ...ingress, extra: "private_sdp" } };
  const { api, requests } = mock(pending, accepted, state, state, state, state, terminated, terminated, terminated);
  assert.deepEqual(await api.get(callId), { status: pending.status });
  assert.deepEqual(await api.get(callId), { status: accepted.status });
  const inputs = [{ ...mic, sdp: "private_sdp" }];
  const expected = { status: connected.status, callsIngress: ingress };
  assert.deepEqual(await api.accept(callId, inputs), expected);
  assert.deepEqual(await api.accept(callId, []), expected);
  await api.mix(callId, "update", inputs);
  await api.mix(callId, "mute", []);
  await api.reject(callId, 480);
  await api.reject(callId, 486);
  await api.terminate(callId);
  const path = "/sip/calls/call%2Fone";
  assert.deepEqual(requests, [
    ["GET", path], ["GET", path],
    ["POST", `${path}/accept`, { initialMixConfig: { inputs: [mic] } }],
    ["POST", `${path}/accept`, {}],
    ["POST", `${path}/mix`, { requestId: "update", mixConfig: { inputs: [mic] } }],
    ["POST", `${path}/mix`, { requestId: "mute", mixConfig: { inputs: [] } }],
    ["POST", `${path}/reject`, { statusCode: 480, reason: "Temporarily Unavailable" }],
    ["POST", `${path}/reject`, { statusCode: 486, reason: "Busy Here" }],
    ["POST", `${path}/terminate`, { reason: "agent_hangup" }],
  ]);
});

test("SIP actions require matching call state, and accept requires confirmed connected ingress", async () => {
  for (const reply of [
    pending, { ...accepted, callsIngress: ingress }, terminated, { ...connected, callId: "stale" },
    { callId, status: connected.status }, { ...connected, callsIngress: null },
    { ...connected, callsIngress: { ...ingress, sessionId: " " } },
    { ...connected, callsIngress: { ...ingress, trackName: "" } },
  ]) {
    await fails(mock(reply).api.accept(callId, []), 200);
  }
  await fails(mock({ status: pending.status }).api.get(callId), 200);
  await fails(mock({ callId, status: "UNKNOWN" }).api.get(callId), 200);
  await fails(mock(accepted).api.mix(callId, "change", []), 200);
  await fails(mock(connected).api.reject(callId, 486), 200);
  await fails(mock({ ...terminated, callId: "stale" }).api.terminate(callId), 200);
});

test("ambiguous responses preserve HTTP status without retrying or exposing server data", async () => {
  const error = { errorCode: "outcome_unknown", errorDescription: "private_fixture" };
  const { api, requests } = mock(Response.json(error, { status: 503 }), connected);
  await fails(api.accept(callId, [mic]), 503, "outcome_unknown");
  assert.equal(requests.length, 1);
  assert.deepEqual(await api.get(callId), { status: connected.status, callsIngress: ingress });
  await fails(mock(new Response("private_sdp", { status: 503 })).api.accept(callId, []), 503);
  await fails(mock(new Response("private_sdp")).api.answer("sender", "private_sdp"), 200);
  const unsafe = Response.json({ errorCode: "private_fixture" }, { status: 409 });
  await fails(mock(unsafe).api.mix(callId, "update", []), 409, "upstream_error");
  const network = new Realtime("example", "private_fixture", async () => {
    throw new Error("private_fixture private_sdp");
  });
  assert.doesNotMatch(JSON.stringify(network), /private_fixture/);
  await fails(network.get(callId), 0, "network_error");
});

test("the same deadline bounds both headers and stalled response bodies", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  for (const stage of ["headers", "body"]) {
    let signal: AbortSignal | null | undefined;
    const api = new Realtime("example", "private_fixture", async (_url, init) => {
      signal = init.signal;
      if (stage === "headers") return new Promise<Response>(() => {});
      return new Response(new ReadableStream());
    });
    const result = fails(api.accept(callId, []), 0, "timeout");
    await new Promise<void>((resolve) => setImmediate(resolve));
    context.mock.timers.tick(60_000);
    await result;
    assert.ok(signal?.aborted);
  }
});

test("empty inputs cannot allocate sessions or issue call mutations", async () => {
  const { api, requests } = mock();
  await fails(api.publish(" ", "0"), 0, "invalid_params");
  await fails(api.subscribe({ sessionId: "", trackName: "mic" }), 0, "invalid_params");
  await fails(api.close("sender", ""), 0, "invalid_params");
  await fails(api.accept("..", []), 0, "invalid_params");
  await fails(api.mix(callId, "", [mic]), 0, "invalid_params");
  assert.deepEqual(requests, []);
});
