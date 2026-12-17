import type { SipEvent } from "./access";
import { SfuError, type CallState, type Realtime, type Track } from "./realtime";

type Mix = { requestId: string; inputs: Track[] };
type Call = {
  id: string;
  installed: Track[];
  caller?: Track;
  pending?: Mix;
  unavailable?: Track[];
  ending?: boolean;
};
type Decision = { callId: string; reject?: 480 | 486 };
type Control = Pick<Realtime, "get" | "accept" | "reject" | "mix" | "terminate">;

const replayWindow = 6 * 60_000;

export class Line {
  constructor(
    private readonly storage: SyncKvStorage,
    private readonly api: Control,
    private readonly microphones: () => Track[],
    private readonly announce: (id: string | null) => void,
  ) {}

  get current() {
    return this.storage.get<Call>("active");
  }

  receive(event: SipEvent) {
    if (this.storage.get(`done:${event.callId}`)) return;
    if (event.type === "sip.call_ended") {
      this.storage.put(`end:${event.callId}`, true);
    } else if (event.type === "sip.incoming_call") {
      const key = `incoming:${event.callId}`;
      if (!this.storage.get(key) && this.current?.id !== event.callId) {
        this.storage.put(key, { callId: event.callId });
      }
    }
  }

  private finish(callId: string) {
    this.storage.put(`done:${callId}`, Date.now() + replayWindow);
    this.storage.delete(`end:${callId}`);
    this.storage.delete(`incoming:${callId}`);
    if (this.current?.id !== callId) return;
    this.storage.delete("active");
    this.announce(null);
  }

  private async lookup(id: string): Promise<CallState> {
    try {
      return await this.api.get(id);
    } catch (error) {
      if (error instanceof SfuError && error.status === 404) {
        return { status: "SIP_CALL_STATUS_TERMINATED" };
      }
      throw error;
    }
  }

  private async reconcile(call: Call, fresh = false) {
    let state: CallState = fresh ? { status: "SIP_CALL_STATUS_PENDING" } : await this.lookup(call.id);
    if (this.storage.get(`end:${call.id}`)) return this.finish(call.id);
    if (state.status === "SIP_CALL_STATUS_PENDING" && !call.caller && !call.ending && this.microphones().length) {
      try {
        state = await this.api.accept(call.id, call.installed);
      } catch {
        state = await this.lookup(call.id);
      }
    }
    if (state.status === "SIP_CALL_STATUS_TERMINATED" || this.storage.get(`end:${call.id}`)) {
      return this.finish(call.id);
    }
    if (call.ending || !this.microphones().length) {
      this.storage.put("active", { ...call, ending: true });
      if (state.status === "SIP_CALL_STATUS_PENDING") await this.api.reject(call.id, 480);
      else await this.api.terminate(call.id);
      return this.finish(call.id);
    }
    if (state.status === "SIP_CALL_STATUS_CONNECTED" && state.callsIngress && !call.caller) {
      call.caller = state.callsIngress;
      this.storage.put("active", call);
      this.announce(call.id);
    }
  }

  private async updateMix(call: Call) {
    const inputs = this.microphones();
    if (!inputs.length || (call.unavailable && sameInputs(call.unavailable, inputs))) return;
    if (!call.pending && sameInputs(call.installed, inputs)) return;
    delete call.unavailable;
    if (!call.pending || !sameInputs(call.pending.inputs, inputs)) {
      call.pending = { requestId: crypto.randomUUID(), inputs };
      this.storage.put("active", call);
    }
    try {
      await this.api.mix(call.id, call.pending.requestId, call.pending.inputs);
    } catch (error) {
      if (error instanceof SfuError && [409, 422].includes(error.status)) {
        delete call.pending;
        if (error.status === 422) call.unavailable = inputs;
        this.storage.put("active", call);
      }
      throw error;
    }
    call.installed = inputs;
    delete call.pending;
    this.storage.put("active", call);
  }

  async tick() {
    for (const [key, expires] of Array.from(this.storage.list<number>({ prefix: "done:" }))) {
      if (expires <= Date.now()) this.storage.delete(key);
    }
    for (const [key] of Array.from(this.storage.list({ prefix: "end:" }))) this.finish(key.slice(4));
    const active = this.current;
    if (active) await this.reconcile(active);

    for (const [key, decision] of Array.from(this.storage.list<Decision>({ prefix: "incoming:" }))) {
      const { callId } = decision;
      const occupying = this.current;
      if (occupying && this.storage.get(`end:${occupying.id}`)) this.finish(occupying.id);
      if (this.storage.get(`end:${callId}`)) {
        this.finish(callId);
        continue;
      }
      const inputs = this.microphones();
      const reject = decision.reject ?? (this.current ? 486 : inputs.length ? undefined : 480);
      if (reject) {
        this.storage.put(key, { callId, reject });
        try {
          await this.api.reject(callId, reject);
        } catch (error) {
          if (!(error instanceof SfuError && [404, 409].includes(error.status))) throw error;
        }
        this.finish(callId);
      } else {
        const call = { id: callId, installed: inputs };
        this.storage.put("active", call);
        this.storage.delete(key);
        await this.reconcile(call, true);
      }
    }
    const connected = this.current;
    if (connected?.caller && !connected.ending && !this.storage.get(`end:${connected.id}`)) {
      await this.updateMix(connected);
    }
  }

  nextCheck(): number | undefined {
    const has = (prefix: string) => Array.from(this.storage.list({ prefix, limit: 1 })).length > 0;
    if (has("end:") || has("incoming:")) return 2_000;
    const call = this.current;
    if (call) return call.caller && !call.pending && !call.ending ? 15_000 : 2_000;
    if (has("done:")) return replayWindow;
  }
}

function sameInputs(left: Track[], right: Track[]) {
  return left.length === right.length && left.every((track, index) =>
    track.sessionId === right[index]?.sessionId && track.trackName === right[index]?.trackName);
}
