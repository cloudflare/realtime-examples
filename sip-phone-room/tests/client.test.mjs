import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { setImmediate as settle } from "node:timers/promises";

const controls = { caller: { pause() {} } };
const peers = [];
let socket;
let pagehide;

class Socket {
  static OPEN = 1;
  sent = [];
  constructor(url) {
    socket = this;
    this.url = url;
  }
  send(data) { this.sent.push(JSON.parse(data)); }
  close() { this.readyState = 3; }
  receive(type, fields) {
    this.onmessage({ data: JSON.stringify({ type, ...fields }) });
    return settle();
  }
}

class Peer {
  iceGatheringState = "complete";
  audio = { receiver: { track: { kind: "audio" } } };
  constructor() { peers.push(this); }
  addTransceiver(track, options) {
    this.sender = { track, ...options };
    return { mid: "0" };
  }
  getTransceivers() { return [this.audio]; }
  setLocalDescription() { this.localDescription = { sdp: this.sender ? "local offer" : "local answer" }; }
  setRemoteDescription(description) { this.remote = description; }
  change(state) {
    this.connectionState = state;
    this.onconnectionstatechange?.();
    return settle();
  }
  close() { this.change("closed"); }
}

function capture() {
  const track = { enabled: true, stop() { this.stopped = true; } };
  return { getTracks: () => [track], getAudioTracks: () => [track] };
}

Object.assign(globalThis, {
  document: { getElementById: (id) => controls[id] ??= {} },
  window: {
    RTCPeerConnection: Peer,
    addEventListener(type, listener) { if (type === "pagehide") pagehide = listener; },
  },
  location: { protocol: "https:", host: "line.test" },
  WebSocket: Socket,
  RTCPeerConnection: Peer,
  MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
});
navigator.mediaDevices = { getUserMedia: capture };
await import("../public/room.js");

afterEach(() => {
  pagehide();
  peers.length = 0;
  delete controls.caller.play;
  navigator.mediaDevices.getUserMedia = capture;
});

async function publish() {
  controls.join.onclick();
  await settle();
  socket.readyState = Socket.OPEN;
  socket.onopen();
  await settle();
  await socket.receive("published", { sdp: "remote answer" });
  return peers.at(-1);
}

async function join(callId) {
  const publisher = await publish();
  await publisher.change("connected");
  await socket.receive("ready", { callId });
  return publisher;
}

test("only a connected publisher sends ready; pushes never consume replies", async () => {
  const publisher = await publish();
  assert.equal(socket.url, "wss://line.test/api/line");
  assert.equal(publisher.sender.direction, "sendonly");
  assert.deepEqual(publisher.remote, { type: "answer", sdp: "remote answer" });
  assert.deepEqual(socket.sent, [{ type: "publish", mid: "0", sdp: "local offer" }]);
  await publisher.change("connected");
  await socket.receive("notice", { message: "untrusted" });
  await socket.receive("call", { callId: "first" });
  assert.deepEqual(socket.sent.at(-1), { type: "ready" });
  assert.doesNotMatch(controls.message.textContent, /untrusted/);
  await socket.receive("ready", { callId: null });
  assert.deepEqual(socket.sent.at(-1), { type: "subscribe", callId: "first" });
  controls.mute.onclick();
  assert.equal(publisher.sender.track.enabled, false);
  controls.join.onclick();
  assert.equal(publisher.sender.track.stopped, true);
  assert.equal(publisher.connectionState, "closed");
  assert.equal(socket.readyState, 3);
  assert.equal(controls.join.textContent, "Join line");
});

test("replacement closes the receiver but waits for the answer reply before subscribing again", async () => {
  await join("first");
  await socket.receive("offer", { sdp: "remote offer" });
  const first = peers[1];
  assert.deepEqual(first.remote, { type: "offer", sdp: "remote offer" });
  assert.equal(first.audio.direction, "recvonly");
  await socket.receive("call", { callId: "second" });
  await socket.receive("call", { callId: "latest" });
  assert.equal(first.connectionState, "closed");
  assert.deepEqual(socket.sent.at(-1), { type: "answer", callId: "first", sdp: "local answer" });
  await socket.receive("subscribed");
  await socket.receive("call", { callId: "latest" });
  assert.deepEqual(socket.sent.slice(4), [{ type: "subscribe", callId: "latest" }]);
  await socket.receive("offer", { sdp: "new offer" });
  await socket.receive("subscribed");
  const latest = peers[2];
  controls.caller.play = async () => { throw new DOMException("blocked", "NotAllowedError"); };
  await latest.change("connected");
  assert.equal(controls.play.hidden, false);
  controls.caller.play = async () => {};
  await controls.play.onclick();
  assert.equal(controls.playback.textContent, "Playing");
  assert.equal(controls.play.hidden, true);
  await socket.receive("call", { callId: null });
  assert.equal(latest.connectionState, "closed");
  assert.equal(controls.caller.srcObject, null);
  await latest.change("failed");
  assert.equal(controls.state.textContent, "Connected");
});

test("receiver errors do not disconnect the microphone before the hangup arrives", async () => {
  await join("old");
  await socket.receive("call", { callId: "next" });
  await socket.receive("error", { message: "obsolete" });
  assert.deepEqual(socket.sent.at(-1), { type: "subscribe", callId: "next" });
  await socket.receive("error", { message: "untrusted" });
  assert.doesNotMatch(controls.message.textContent, /untrusted/);
  assert.equal(controls.join.textContent, "Leave");
  assert.equal(peers[0].sender.track.stopped, undefined);
  await socket.receive("call", { callId: null });
  assert.equal(controls.playback.textContent, "Waiting for a call");
  await socket.receive("call", { callId: "redial" });
  assert.deepEqual(socket.sent.at(-1), { type: "subscribe", callId: "redial" });
  controls.join.onclick();
  const stale = socket;
  const publisher = await join(null);
  stale.onclose();
  await stale.receive("call", { callId: "old" });
  assert.equal(controls.state.textContent, "Connected");
  await publisher.change("failed");
  assert.equal(publisher.sender.track.stopped, true);
  assert.equal(controls.join.textContent, "Retry");
});

test("a closed receiver cannot stall the next offer or surface a late playback failure", async (context) => {
  await join("old");
  const remote = Promise.withResolvers();
  context.mock.method(Peer.prototype, "setRemoteDescription", () => remote.promise, { times: 1 });
  await socket.receive("offer", { sdp: "old offer" });
  await socket.receive("call", { callId: "next" });
  assert.deepEqual(socket.sent.at(-1), { type: "subscribe", callId: "next" });
  remote.resolve();
  await settle();
  assert.equal(peers[1].localDescription, undefined);

  const playback = Promise.withResolvers();
  controls.caller.play = () => playback.promise;
  await socket.receive("offer", { sdp: "next offer" });
  await socket.receive("subscribed");
  await peers[2].change("connected");
  assert.ok(controls.caller.srcObject);
  await socket.receive("call", { callId: null });
  playback.reject(new DOMException("blocked", "NotAllowedError"));
  await settle();
  assert.equal(controls.play.hidden, true);
  assert.equal(controls.playback.textContent, "Waiting for a call");
});

test("permission denial offers a retry; losing the mic cancels a pending socket", async () => {
  navigator.mediaDevices.getUserMedia = () => { throw new DOMException("untrusted", "NotAllowedError"); };
  controls.join.onclick();
  assert.match(controls.message.textContent, /Allow microphone access/);
  assert.doesNotMatch(controls.message.textContent, /untrusted/);
  assert.equal(controls.join.textContent, "Retry");
  const stream = capture();
  navigator.mediaDevices.getUserMedia = () => stream;
  controls.join.onclick();
  await settle();
  stream.getTracks()[0].onended();
  socket.onopen();
  assert.equal(peers.length, 0);
  assert.equal(socket.readyState, 3);
});

test("a late permission grant cannot reopen a left line or replace the new microphone", async () => {
  const prompt = Promise.withResolvers();
  navigator.mediaDevices.getUserMedia = () => prompt.promise;
  controls.join.onclick();
  controls.join.onclick();
  navigator.mediaDevices.getUserMedia = capture;
  const publisher = await join(null);
  const old = capture();
  prompt.resolve(old);
  await settle();
  assert.equal(old.getTracks()[0].stopped, true);
  socket.onclose();
  assert.equal(publisher.sender.track.stopped, true);
  assert.equal(controls.join.textContent, "Retry");
});
