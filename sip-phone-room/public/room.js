const select = (id) => document.getElementById(id);
const state = select("state");
const join = select("join");
const mute = select("mute");
const play = select("play");
const caller = select("caller");
const playback = select("playback");
const message = select("message");
const configuration = {
  bundlePolicy: "max-bundle",
  iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
};
let line;

function showState(label, action) {
  state.textContent = label;
  state.className = label.toLowerCase();
  join.textContent = action;
}

function showMic(track) {
  mute.disabled = !track;
  mute.textContent = track && !track.enabled ? "Unmute" : "Mute";
  select("mic").textContent = !track ? "Off until you join" : track.enabled ? "On" : "Muted";
}

function showPlayback(label, blocked = false) {
  playback.textContent = label;
  if (!blocked && document.activeElement === play) playback.focus();
  play.hidden = !blocked;
}

async function playCaller() {
  const stream = caller.srcObject;
  if (!stream) return;
  try {
    await caller.play();
    if (caller.srcObject === stream) showPlayback("Playing");
  } catch (error) {
    if (caller.srcObject !== stream) return;
    showPlayback(error?.name === "NotAllowedError" ? "Playback blocked" : "Playback failed", true);
  }
}

async function localSdp(peer) {
  await peer.setLocalDescription();
  if (peer.connectionState === "closed") return;
  if (peer.iceGatheringState !== "complete") {
    await new Promise((resolve) => {
      const timer = setTimeout(finish, 1000);
      function finish() {
        clearTimeout(timer);
        peer.onicegatheringstatechange = null;
        resolve();
      }
      peer.onicegatheringstatechange = () => {
        if (peer.iceGatheringState === "complete") finish();
      };
    });
  }
  return peer.localDescription.sdp;
}

async function answerOffer(peer, sdp) {
  await peer.setRemoteDescription({ type: "offer", sdp });
  if (peer.connectionState === "closed") return;
  const [audio] = peer.getTransceivers();
  if (audio.receiver.track.kind !== "audio") throw new Error("Expected audio");
  audio.direction = "recvonly";
  return { track: audio.receiver.track, sdp: await localSdp(peer) };
}

class Line {
  async start() {
    showState("Connecting", "Leave");
    message.textContent = "";
    select("mic").textContent = "Allow microphone access";
    showPlayback("Joining the line…");
    if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
      return this.leave("Use a browser with WebRTC and microphone access over HTTPS or localhost.");
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (line !== this) return stream.getTracks().forEach((track) => track.stop());
      [this.mic] = stream.getAudioTracks();
      this.mic.onended = () => this.leave("Microphone disconnected. Check your input and retry.");
      showMic(this.mic);
    } catch (error) {
      if (error?.name === "NotAllowedError") return this.leave("Allow microphone access, then retry.");
      if (error?.name === "NotFoundError") return this.leave("Connect a microphone, then retry.");
      return this.leave("Could not start the microphone. Check your audio settings and retry.");
    }

    this.startTimeout();
    const unavailable = "Could not open the line. Check your sign-in and connection, then retry.";
    try {
      const scheme = location.protocol === "https:" ? "wss:" : "ws:";
      const socket = this.socket = new WebSocket(`${scheme}//${location.host}/api/line`);
      socket.onmessage = ({ data }) => this.receive(data);
      socket.onerror = socket.onclose = () => {
        this.leave(this.publisher ? "Connection lost. Rejoin the line." : unavailable);
      };
      socket.onopen = () => {
        if (line !== this) return;
        this.publish().catch(() => this.leave("Could not join the line. Check your connection and retry."));
      };
    } catch {
      this.leave(unavailable);
    }
  }

  startTimeout() {
    this.timer = setTimeout(() => this.leave("Connection timed out. Check your network and retry."), 20000);
  }

  request(payload, expected) {
    if (line !== this || this.pending || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("Line unavailable");
    }
    return new Promise((resolve, reject) => {
      this.pending = { expected, resolve, reject };
      this.socket.send(JSON.stringify(payload));
    });
  }

  receive(data) {
    if (line !== this) return;
    try {
      const reply = JSON.parse(data);
      const { type, callId } = reply;
      if (type === "notice") {
        message.textContent = "The line reported a problem. Check that you and the caller can hear each other.";
        return;
      }
      if (type === "published" || type === "offer") {
        if (typeof reply.sdp !== "string" || !reply.sdp) throw new Error("Invalid SDP");
      }
      if (type === "call" || type === "ready") {
        if (callId !== null && (typeof callId !== "string" || !callId)) throw new Error("Invalid call");
      }
      if (type === "call") {
        if (this.ready) this.setCall(callId);
        else this.earlyCall = callId;
        return;
      }
      const pending = this.pending;
      if (!pending || (type !== pending.expected && type !== "error")) throw new Error("Unexpected reply");
      this.pending = null;
      if (type === "error") pending.reject();
      else pending.resolve(reply);
    } catch {
      this.leave("Unexpected response from the line. Retry to reconnect.");
    }
  }

  watchConnection(peer) {
    return new Promise((resolve) => {
      peer.onconnectionstatechange = () => {
        if (line !== this || (peer !== this.publisher && peer !== this.call?.peer)) return;
        if (peer.connectionState === "connected") resolve();
        if (["disconnected", "failed", "closed"].includes(peer.connectionState)) {
          if (peer === this.publisher) this.leave("Microphone connection lost. Check your network and rejoin.");
          else this.receiverLost(this.call);
        }
      };
      peer.onconnectionstatechange();
    });
  }

  async publish() {
    const peer = this.publisher = new RTCPeerConnection(configuration);
    const connected = this.watchConnection(peer);
    const transceiver = peer.addTransceiver(this.mic, { direction: "sendonly" });
    const sdp = await localSdp(peer);
    const answer = await this.request({ type: "publish", sdp, mid: transceiver.mid }, "published");
    await peer.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    await connected;
    const snapshot = await this.request({ type: "ready" }, "ready");
    if (line !== this) return;
    clearTimeout(this.timer);
    this.ready = true;
    showState("Connected", "Leave");
    this.setCall(this.earlyCall === undefined ? snapshot.callId : this.earlyCall);
  }

  setCall(id) {
    if (this.call?.id === id) return;
    const previous = this.call;
    this.call = id === null ? null : { id };
    previous?.cancel?.();
    previous?.peer?.close();
    caller.pause();
    caller.srcObject = null;
    if (line !== this) return;
    if (previous) message.textContent = "";
    showPlayback(id ? "Connecting caller…" : "Waiting for a call");
    if (!this.negotiating && this.call) this.subscribe();
  }

  receiverLost(call) {
    if (call !== this.call || call.failed) return;
    call.failed = true;
    call.cancel?.();
    call.peer?.close();
    caller.pause();
    caller.srcObject = null;
    showPlayback("Caller audio unavailable");
    message.textContent = "The caller may have hung up. Your microphone stays connected. If the call continues, leave and rejoin.";
  }

  async subscribe() {
    this.negotiating = true;
    while (this.call && !this.call.peer && !this.call.failed) {
      const call = this.call;
      const callId = call.id;
      this.startTimeout();
      try {
        const offer = await this.request({ type: "subscribe", callId }, "offer");
        if (call !== this.call) continue;
        const peer = call.peer = new RTCPeerConnection(configuration);
        const connected = this.watchConnection(peer);
        const cancelled = new Promise((resolve) => { call.cancel = resolve; });
        const answer = await Promise.race([answerOffer(peer, offer.sdp), cancelled]);
        if (call !== this.call || call.failed) continue;
        await this.request({ type: "answer", callId, sdp: answer.sdp }, "subscribed");
        await Promise.race([connected, cancelled]);
        if (call !== this.call || call.failed) continue;
        caller.srcObject = new MediaStream([answer.track]);
        playCaller();
      } catch {
        this.receiverLost(call);
      } finally {
        clearTimeout(this.timer);
      }
    }
    this.negotiating = false;
  }

  leave(reason = "") {
    if (line !== this) return;
    line = null;
    clearTimeout(this.timer);
    this.pending?.reject();
    this.pending = null;
    this.socket?.close();
    this.publisher?.close();
    this.mic?.stop();
    this.setCall(null);
    showMic(null);
    showPlayback("Not connected");
    message.textContent = reason;
    if (reason) showState("Disconnected", "Retry");
    else showState("Idle", "Join line");
  }
}

join.disabled = false;
join.onclick = () => {
  if (line) return line.leave();
  line = new Line();
  line.start();
};
mute.onclick = () => {
  line.mic.enabled = !line.mic.enabled;
  showMic(line.mic);
};
play.onclick = playCaller;
window.addEventListener("pagehide", () => line?.leave());
