import { DurableObject } from "cloudflare:workers";
import type { SipEvent } from "./access";
import { Line } from "./line";
import { Realtime, SfuError, type Media } from "./realtime";
import type { Env } from "./worker";

type Handle = Pick<Media, "sessionId" | "mid">;
type Retirement = Handle & { expires: number };
type Operator = {
  microphone?: Handle;
  ready?: boolean;
  receiver?: Handle & { callId: string; answered: boolean };
};

function operator(socket: WebSocket): Operator {
  return socket.deserializeAttachment() ?? {};
}

function send(socket: WebSocket, message: object) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

export class PhoneRoom extends DurableObject<Env> {
  private readonly api = new Realtime(this.env.REALTIME_SFU_APP_ID, this.env.REALTIME_SFU_BEARER_TOKEN);
  private readonly line = new Line(this.ctx.storage.kv, this.api, () => this.microphones(), (id) => this.announce(id));
  private readonly negotiating = new Set<WebSocket>();
  private running?: Promise<void>;
  private dirty = false;

  async fetch(): Promise<Response> {
    if (this.ctx.getWebSockets().length >= 32) return new Response(null, { status: 429 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async handleSipEvent(event: SipEvent) {
    this.line.receive(event);
    await this.schedule();
  }

  private microphones() {
    return this.ctx.getWebSockets().flatMap((socket) => {
      const peer = operator(socket);
      return socket.readyState === WebSocket.OPEN && peer.ready && peer.microphone
        ? [{ sessionId: peer.microphone.sessionId, trackName: "mic" }] : [];
    }).sort((left, right) => left.sessionId.localeCompare(right.sessionId));
  }

  private retire(handle?: Handle) {
    if (!handle) return;
    const { sessionId, mid } = handle;
    this.ctx.storage.kv.put(`close:${sessionId}`, { sessionId, mid, expires: Date.now() + 60_000 });
  }

  private announce(callId: string | null) {
    for (const socket of this.ctx.getWebSockets()) {
      const peer = operator(socket);
      if (peer.receiver && peer.receiver.callId !== callId && !this.negotiating.has(socket)) {
        this.retire(peer.receiver);
        delete peer.receiver;
        socket.serializeAttachment(peer);
      }
      if (peer.ready) send(socket, { type: "call", callId });
    }
  }

  private async schedule() {
    await this.ctx.storage.setAlarm(Date.now() + 3_000);
    this.ctx.waitUntil(this.run());
  }

  async alarm() {
    await this.run();
  }

  private run() {
    this.dirty = true;
    this.running ??= this.synchronize().finally(() => { this.running = undefined; });
    return this.running;
  }

  private async synchronize() {
    do {
      this.dirty = false;
      try {
        await this.line.tick();
      } catch {
        for (const socket of this.ctx.getWebSockets()) {
          send(socket, { type: "notice", message: "Unable to confirm call state." });
        }
      }
      const pending = this.ctx.storage.kv.list<Retirement>({ prefix: "close:", limit: 8 });
      await Promise.all(Array.from(pending, async ([key, handle]) => {
        try {
          await this.api.close(handle.sessionId, handle.mid);
        } catch (error) {
          if (!(error instanceof SfuError && [404, 410].includes(error.status))) {
            if (handle.expires > Date.now()) return;
            console.warn("Track close unconfirmed after one minute");
          }
        }
        this.ctx.storage.kv.delete(key);
      }));
      const cleanup = Array.from(this.ctx.storage.kv.list({ prefix: "close:", limit: 1 })).length;
      const delay = cleanup ? 3_000 : this.line.nextCheck();
      if (delay) await this.ctx.storage.setAlarm(Date.now() + delay);
      else await this.ctx.storage.deleteAlarm();
    } while (this.dirty);
  }

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    if (typeof data !== "string" || data.length > 64 * 1024 || this.negotiating.has(socket)) {
      socket.close(1008, "Invalid signaling message");
      return;
    }
    this.negotiating.add(socket);
    try {
      const message: unknown = JSON.parse(data);
      if (!message || typeof message !== "object" || !("type" in message)) throw new Error();
      const peer = operator(socket);
      const call = this.line.current;
      const sdp = "sdp" in message && typeof message.sdp === "string" && message.sdp;
      if (message.type === "publish" && !peer.microphone && sdp && "mid" in message &&
          typeof message.mid === "string" && message.mid.length <= 64) {
        const published = await this.api.publish(sdp, message.mid);
        if (socket.readyState !== WebSocket.OPEN) {
          this.retire(published);
          return;
        }
        peer.microphone = { sessionId: published.sessionId, mid: published.mid };
        socket.serializeAttachment(peer);
        send(socket, { type: "published", sdp: published.sdp });
      } else if (message.type === "ready" && peer.microphone && !peer.ready) {
        peer.ready = true;
        socket.serializeAttachment(peer);
        send(socket, { type: "ready", callId: call?.caller ? call.id : null });
        this.ctx.waitUntil(this.schedule());
      } else if (peer.ready && call?.caller && "callId" in message && message.callId === call.id) {
        if (message.type === "subscribe" && !peer.receiver) {
          const offer = await this.api.subscribe(call.caller);
          if (socket.readyState !== WebSocket.OPEN || this.line.current?.id !== call.id) {
            this.retire(offer);
            await this.schedule();
            throw new Error();
          }
          peer.receiver = { callId: call.id, sessionId: offer.sessionId, mid: offer.mid, answered: false };
          socket.serializeAttachment(peer);
          send(socket, { type: "offer", sdp: offer.sdp });
        } else if (message.type === "answer" && sdp && peer.receiver?.callId === call.id && !peer.receiver.answered) {
          await this.api.answer(peer.receiver.sessionId, sdp);
          if (socket.readyState !== WebSocket.OPEN || this.line.current?.id !== call.id) throw new Error();
          peer.receiver.answered = true;
          socket.serializeAttachment(peer);
          send(socket, { type: "subscribed" });
        } else throw new Error();
      } else throw new Error();
    } catch {
      send(socket, { type: "error", message: "Audio negotiation failed." });
    } finally {
      this.negotiating.delete(socket);
      await this.releaseUnused(socket);
    }
  }

  private async releaseUnused(socket: WebSocket) {
    if (this.negotiating.has(socket)) return;
    const peer = operator(socket);
    if (socket.readyState !== WebSocket.OPEN) {
      this.retire(peer.receiver);
      this.retire(peer.microphone);
      socket.serializeAttachment({});
    } else if (peer.receiver && peer.receiver.callId !== this.line.current?.id) {
      this.retire(peer.receiver);
      delete peer.receiver;
      socket.serializeAttachment(peer);
    } else return;
    await this.schedule();
  }

  async webSocketClose(socket: WebSocket) {
    socket.close();
    await this.releaseUnused(socket);
  }

  async webSocketError(socket: WebSocket) {
    socket.close(1011, "Signaling interrupted");
    await this.releaseUnused(socket);
  }
}
