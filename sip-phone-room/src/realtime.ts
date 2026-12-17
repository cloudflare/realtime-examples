export type Track = { sessionId: string; trackName: string };
export type Media = { sessionId: string; mid: string; sdp: string };

const callStatuses = [
  "SIP_CALL_STATUS_PENDING",
  "SIP_CALL_STATUS_ACCEPTED",
  "SIP_CALL_STATUS_CONNECTED",
  "SIP_CALL_STATUS_TERMINATED",
] as const;

export type CallState = {
  status: (typeof callStatuses)[number];
  callsIngress?: Track;
};

const safeCodes = new Set([
  "invalid_response", "network_error", "timeout", "unauthorized", "not_found",
  "invalid_params", "decoding_error", "payload_too_large", "session_error",
  "invalid_session_description", "not_found_track_error", "empty_track_error",
  "repeated_local_track_error", "close_track_error", "retryable_transient_error",
  "temporarily_unavailable_error", "transport_unavailable_error", "internal_error",
  "invalid_state", "conflict", "mix_attachment_failed", "backend_error", "outcome_unknown",
]);

export class SfuError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: unknown) {
    const safe = typeof code === "string" && safeCodes.has(code) ? code : "upstream_error";
    super(safe);
    this.name = "SfuError";
    this.status = status;
    this.code = safe;
  }
}

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
type Fields = Record<string, unknown>;

function valid(condition: unknown, status = 200): asserts condition {
  if (!condition) throw new SfuError(status, status ? "invalid_response" : "invalid_params");
}

function isObject(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, status = 0): string {
  valid(typeof value === "string" && value.trim().length > 0, status);
  return value;
}

function segment(value: string): string {
  valid(value !== "." && value !== "..", 0);
  try {
    return encodeURIComponent(text(value));
  } catch {
    throw new SfuError(0, "invalid_params");
  }
}

function readTrack(value: unknown, status: number): Track {
  valid(isObject(value), status);
  return { sessionId: text(value.sessionId, status), trackName: text(value.trackName, status) };
}

function hasError(value: Fields): boolean {
  return "errorCode" in value || "errorDescription" in value;
}

function trackResult(data: Fields, closingMid?: string): Fields {
  valid(Array.isArray(data.tracks) && data.tracks.length === 1);
  const result: unknown = data.tracks[0];
  valid(isObject(result));
  if (closingMid !== undefined) {
    valid(result.mid === closingMid);
    if (result.errorCode === "close_track_error") return result;
  }
  if (hasError(result)) throw new SfuError(200, result.errorCode);
  return result;
}

export class Realtime {
  readonly #base: string;
  readonly #authorization: string;
  readonly #fetcher: Fetcher;

  constructor(appId: string, appSecret: string, fetcher: Fetcher = (url, init) => fetch(url, init)) {
    this.#base = `https://rtc.live.cloudflare.com/v1/apps/${segment(appId)}`;
    this.#authorization = `Bearer ${text(appSecret)}`;
    this.#fetcher = fetcher;
  }

  async #request(method: "GET" | "POST" | "PUT", path: string, body?: Fields) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject();
      }, 10_000);
    });
    let response: Response | undefined;
    let data: unknown;
    try {
      const request = this.#fetcher(this.#base + path, {
        method,
        headers: {
          Authorization: this.#authorization,
          ...(body && { "Content-Type": "application/json" }),
        },
        ...(body && { body: JSON.stringify(body) }),
        redirect: "manual",
        signal: controller.signal,
      });
      response = await Promise.race([request, deadline]);
      data = await Promise.race([response.json(), deadline]);
    } catch (error) {
      if (controller.signal.aborted) throw new SfuError(0, "timeout");
      if (response && error instanceof SyntaxError) throw new SfuError(response.status, "invalid_response");
      throw new SfuError(0, "network_error");
    } finally {
      clearTimeout(timer);
    }
    const { status } = response;
    valid(isObject(data), status);
    if (!response.ok || hasError(data)) throw new SfuError(status, data.errorCode);
    valid(status === 200 || (status === 201 && path === "/sessions/new"), status);
    return { data, status };
  }

  async publish(sdp: string, mid: string): Promise<Media> {
    return this.#addTrack({ location: "local", trackName: "mic", mid: text(mid) }, text(sdp));
  }

  async subscribe(track: Track): Promise<Media> {
    return this.#addTrack({ location: "remote", ...readTrack(track, 0) });
  }

  async #addTrack(
    track: { location: "local"; trackName: "mic"; mid: string } | (Track & { location: "remote" }),
    offer?: string,
  ): Promise<Media> {
    const session = await this.#request("POST", "/sessions/new");
    const sessionId = text(session.data.sessionId, session.status);
    const remote = track.location === "remote";
    if (remote) valid(sessionId !== track.sessionId, session.status);
    const { data } = await this.#request("POST", `/sessions/${segment(sessionId)}/tracks/new`, {
      tracks: [track],
      sessionDescription: offer ? { type: "offer", sdp: offer } : undefined,
    });
    const result = trackResult(data);
    valid(result.location === undefined || result.location === track.location);
    valid(result.trackName === undefined || result.trackName === track.trackName);
    if (remote) valid(result.sessionId === undefined || result.sessionId === track.sessionId);
    else valid(result.mid === track.mid);
    valid(data.requiresImmediateRenegotiation === undefined || data.requiresImmediateRenegotiation === remote);
    const description = data.sessionDescription;
    valid(isObject(description) && description.type === (remote ? "offer" : "answer"));
    return { sessionId, mid: text(result.mid, 200), sdp: text(description.sdp, 200) };
  }

  async answer(sessionId: string, sdp: string): Promise<void> {
    const { data } = await this.#request("PUT", `/sessions/${segment(sessionId)}/renegotiate`, {
      sessionDescription: { type: "answer", sdp: text(sdp) },
    });
    valid(data.tracks === undefined && data.sessionDescription === undefined);
  }

  async close(sessionId: string, mid: string): Promise<void> {
    const { data } = await this.#request("PUT", `/sessions/${segment(sessionId)}/tracks/close`, {
      tracks: [{ mid: text(mid) }],
      force: true,
    });
    valid(data.requiresImmediateRenegotiation === undefined || data.requiresImmediateRenegotiation === false);
    trackResult(data, mid);
  }

  async #call(callId: string, action?: "accept" | "reject" | "mix" | "terminate", body?: Fields): Promise<CallState> {
    const path = `/sip/calls/${segment(callId)}`;
    const { data } = action
      ? await this.#request("POST", `${path}/${action}`, body)
      : await this.#request("GET", path);
    const status = callStatuses.find((candidate) => candidate === data.status);
    valid(data.callId === callId && status);
    const state: CallState = { status };
    if (data.callsIngress !== undefined) state.callsIngress = readTrack(data.callsIngress, 200);
    if (action === "accept" || action === "mix") valid(status === "SIP_CALL_STATUS_CONNECTED");
    if (action === "accept") valid(state.callsIngress);
    if (action === "reject" || action === "terminate") valid(status === "SIP_CALL_STATUS_TERMINATED");
    return state;
  }

  async get(callId: string): Promise<CallState> {
    return this.#call(callId);
  }

  async accept(callId: string, inputs: Track[]): Promise<CallState> {
    const tracks = inputs.map((track) => readTrack(track, 0));
    return this.#call(callId, "accept", tracks.length ? { initialMixConfig: { inputs: tracks } } : {});
  }

  async reject(callId: string, status: 480 | 486): Promise<void> {
    await this.#call(callId, "reject", {
      statusCode: status,
      reason: status === 486 ? "Busy Here" : "Temporarily Unavailable",
    });
  }

  async mix(callId: string, requestId: string, inputs: Track[]): Promise<void> {
    await this.#call(callId, "mix", {
      requestId: text(requestId),
      mixConfig: { inputs: inputs.map((track) => readTrack(track, 0)) },
    });
  }

  async terminate(callId: string): Promise<void> {
    await this.#call(callId, "terminate", { reason: "agent_hangup" });
  }
}
