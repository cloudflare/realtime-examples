import assert from "node:assert/strict";
import { mock, test, type Mock } from "node:test";
import type { SipEvent } from "../src/access";
import { Line } from "../src/line";
import { SfuError, type CallState, type Realtime, type Track } from "../src/realtime";

const mic = { sessionId: "operator-one", trackName: "mic" };
const otherMic = { sessionId: "operator-two", trackName: "mic" };

function storage(): SyncKvStorage {
  const entries = new Map<string, unknown>();
  return {
    get<Value>(key: string) {
      return structuredClone(entries.get(key)) as Value | undefined;
    },
    put(key, value) {
      entries.set(key, structuredClone(value));
    },
    delete: key => entries.delete(key),
    list<Value>({ prefix = "", limit }: SyncKvListOptions = {}) {
      const keys = [...entries.keys()].filter(key => key.startsWith(prefix)).sort().slice(0, limit);
      return keys.map((key): [string, Value] => [key, structuredClone(entries.get(key)) as Value]);
    },
  };
}

function connected(callId: string): CallState {
  return {
    status: "SIP_CALL_STATUS_CONNECTED",
    callsIngress: { sessionId: `phone-${callId}`, trackName: "caller" },
  };
}

function room(...microphones: Track[]) {
  const saved = storage();
  const announced: (string | null)[] = [];
  const api = {
    accept: mock.fn<Realtime["accept"]>(async callId => connected(callId)),
    get: mock.fn<Realtime["get"]>(async callId => connected(callId)),
    reject: mock.fn<Realtime["reject"]>(async () => {}),
    mix: mock.fn<Realtime["mix"]>(async () => {}),
    terminate: mock.fn<Realtime["terminate"]>(async () => {}),
  };
  const rehydrate = () => new Line(saved, api, () => structuredClone(microphones), id => announced.push(id));
  return { line: rehydrate(), rehydrate, microphones, api, announced };
}

function calls<Args extends unknown[]>(method: Mock<(...args: Args) => unknown>) {
  return method.mock.calls.map(call => call.arguments);
}

async function deliver(line: Line, callId: string, type: SipEvent["type"] = "sip.incoming_call") {
  line.receive({ type, callId, id: `${type}:${callId}` });
  await line.tick();
}

async function uncertain(): Promise<never> {
  throw new SfuError(503, "outcome_unknown");
}

test("two successive calls each connect their own caller and end cleanly", async () => {
  const { line, api, announced } = room(mic);
  for (const callId of ["first", "second"]) {
    await deliver(line, callId);
    assert.deepEqual(line.current?.caller, connected(callId).callsIngress);
    await deliver(line, callId, "sip.call_ended");
    assert.equal(line.current, undefined);
  }
  assert.deepEqual(calls(api.accept), [["first", [mic]], ["second", [mic]]]);
  assert.deepEqual(announced, ["first", null, "second", null]);
  assert.deepEqual(calls(api.mix), []);
  assert.deepEqual(calls(api.terminate), []);
});

test("an empty room rejects with 480 and a busy room with 486, without reconsidering duplicates", async () => {
  const { line, api, microphones, announced } = room();
  await deliver(line, "empty");
  microphones.push(mic);
  await deliver(line, "empty");
  await deliver(line, "active");
  await deliver(line, "busy");
  assert.equal(line.current?.id, "active");
  await deliver(line, "active", "sip.call_ended");
  await deliver(line, "busy");
  assert.deepEqual(calls(api.reject), [["empty", 480], ["busy", 486]]);
  assert.deepEqual(calls(api.accept), [["active", [mic]]]);
  assert.deepEqual(announced, ["active", null]);
});

test("duplicates and out-of-order deliveries cannot reopen a call or displace its successor", async () => {
  const { line, api, announced } = room(mic);
  await deliver(line, "old", "sip.call_ended");
  await deliver(line, "old");
  await deliver(line, "old", "sip.call_connected");
  await deliver(line, "live");
  await deliver(line, "live");
  await deliver(line, "old", "sip.call_ended");
  assert.equal(line.current?.id, "live");
  await deliver(line, "live", "sip.call_ended");
  await deliver(line, "live");
  assert.equal(line.current, undefined);
  assert.deepEqual(calls(api.accept), [["live", [mic]]]);
  assert.deepEqual(calls(api.reject), []);
  assert.deepEqual(announced, ["live", null]);
});

test("a delayed accept cannot announce a call that ended in flight", async () => {
  const { line, api, announced } = room(mic);
  api.accept.mock.mockImplementationOnce(async callId => {
    line.receive({ type: "sip.call_ended", callId, id: "ended" });
    return connected(callId);
  });
  await deliver(line, "first");
  await deliver(line, "first", "sip.call_connected");
  assert.equal(line.current, undefined);
  assert.ok(announced.every(id => id === null));
});

test("a lost accept response is reconciled by GET only once connected ingress is available", async () => {
  const { line, api, announced } = room(mic);
  api.accept.mock.mockImplementationOnce(uncertain);
  api.get.mock.mockImplementationOnce(async () => ({ status: "SIP_CALL_STATUS_CONNECTED" }));
  await deliver(line, "first");
  assert.deepEqual(calls(api.get), [["first"]]);
  assert.deepEqual(announced, []);
  await line.tick();
  assert.deepEqual(line.current?.caller, connected("first").callsIngress);
  assert.deepEqual(announced, ["first"]);
  assert.deepEqual(calls(api.accept), [["first", [mic]]]);
});

test("a stale pending GET must not retry accept if the call ended during lookup", async () => {
  const { line, api, announced } = room(mic);
  api.accept.mock.mockImplementationOnce(uncertain);
  api.get.mock.mockImplementationOnce(async () => ({ status: "SIP_CALL_STATUS_PENDING" }));
  await deliver(line, "first");
  assert.equal(line.current?.id, "first");

  api.get.mock.mockImplementationOnce(async callId => {
    line.receive({ type: "sip.call_ended", callId, id: "ended" });
    return { status: "SIP_CALL_STATUS_PENDING" };
  });
  await line.tick();
  assert.equal(api.accept.mock.callCount(), 1);
  assert.equal(line.current, undefined);
  assert.ok(announced.every(id => id === null));
});

test("after rehydration a missed end webhook does not cause a false busy response", async () => {
  const { line, rehydrate, api, announced } = room(mic);
  await deliver(line, "first");
  const restored = rehydrate();
  api.get.mock.mockImplementationOnce(async () => ({ status: "SIP_CALL_STATUS_TERMINATED" }));
  await deliver(restored, "second");
  assert.ok(calls(api.get).some(([callId]) => callId === "first"));
  assert.deepEqual(calls(api.reject), []);
  assert.deepEqual(restored.current?.caller, connected("second").callsIngress);
  assert.deepEqual(announced, ["first", null, "second"]);
});

test("a transient GET failure preserves the call but a 404 ends it", async () => {
  const { line, api, announced } = room(mic);
  await deliver(line, "first");
  api.get.mock.mockImplementationOnce(async () => { throw new SfuError(0, "timeout"); });
  await assert.rejects(line.tick(), /timeout/);
  assert.equal(line.current?.id, "first");
  assert.deepEqual(announced, ["first"]);
  api.get.mock.mockImplementationOnce(async () => { throw new SfuError(404, "not_found"); });
  await line.tick();
  assert.equal(line.current, undefined);
  assert.deepEqual(announced, ["first", null]);
});

test("an uncertain mix retries the identical request after rehydration and stops on success", async () => {
  const { line, rehydrate, api, microphones } = room(mic);
  await deliver(line, "first");
  microphones.push(otherMic);
  api.mix.mock.mockImplementationOnce(uncertain);
  await assert.rejects(line.tick(), /outcome_unknown/);
  const requestId = calls(api.mix)[0]?.[1];
  assert.ok(requestId);
  const update = ["first", requestId, [mic, otherMic]];
  assert.deepEqual(calls(api.mix), [update]);
  const restored = rehydrate();
  await restored.tick();
  await restored.tick();
  assert.deepEqual(calls(api.mix), [update, update]);
});

test("only the last disconnect hangs up, clears the line and notifies the room once", async () => {
  const { line, api, microphones, announced } = room(mic, otherMic);
  await deliver(line, "first");
  microphones.pop();
  await line.tick();
  assert.deepEqual(calls(api.mix)[0]?.[2], [mic]);
  assert.deepEqual(calls(api.terminate), []);
  microphones.pop();
  await line.tick();
  await line.tick();
  assert.deepEqual(calls(api.terminate), [["first"]]);
  assert.equal(line.current, undefined);
  assert.deepEqual(announced, ["first", null]);
});

test("a hangup and redial during a mix install do not leave the line busy", async () => {
  const { line, api, microphones, announced } = room(mic);
  await deliver(line, "first");
  microphones.push(otherMic);
  api.mix.mock.mockImplementationOnce(async () => {
    line.receive({ type: "sip.call_ended", id: "end", callId: "first" });
    line.receive({ type: "sip.incoming_call", id: "start", callId: "second" });
  });
  await line.tick();
  await line.tick();
  assert.deepEqual(calls(api.reject), []);
  assert.deepEqual(announced, ["first", null, "second"]);
});

test("an unavailable mic neither blocks busy decisions nor loops on unchanged inputs", async () => {
  const { line, api, microphones } = room(mic);
  await deliver(line, "first");
  microphones.push(otherMic);
  api.mix.mock.mockImplementationOnce(async () => { throw new SfuError(422, "mix_attachment_failed"); });
  await assert.rejects(deliver(line, "second"), /mix_attachment_failed/);
  await line.tick();
  assert.deepEqual(calls(api.reject), [["second", 486]]);
  assert.equal(api.mix.mock.callCount(), 1);
  microphones[1] = { ...otherMic, sessionId: "rejoined" };
  await line.tick();
  assert.equal(api.mix.mock.callCount(), 2);
});

test("the last operator leaving during an uncertain answer releases pending and accepted calls", async () => {
  for (const status of ["SIP_CALL_STATUS_PENDING", "SIP_CALL_STATUS_ACCEPTED"] as const) {
    const { line, api, microphones } = room(mic);
    api.accept.mock.mockImplementationOnce(uncertain);
    api.get.mock.mockImplementation(async () => ({ status }));
    await deliver(line, "first");
    microphones.pop();
    await line.tick();
    assert.equal(line.current, undefined);
    assert.deepEqual(calls(api.reject), status === "SIP_CALL_STATUS_PENDING" ? [["first", 480]] : []);
    assert.deepEqual(calls(api.terminate), status === "SIP_CALL_STATUS_ACCEPTED" ? [["first"]] : []);
  }
});
