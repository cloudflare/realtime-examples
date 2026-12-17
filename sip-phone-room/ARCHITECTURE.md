# How the support line works

The Worker admits operators and verifies events. One SQLite-backed Durable
Object owns the line for one SIP configuration. The SFU owns the call and
transports the audio. The application WebSocket carries signaling only.

```mermaid
flowchart LR
    Phone <-->|Voice| Provider[SIP provider]
    Provider <-->|SIP over TLS and plain RTP| SFU[Realtime SFU]
    SFU -->|Caller track| Browser[Browser operator]
    Browser -->|Microphone| SFU
    Browser <-->|Access and signaling| Worker
    SFU -->|Signed events| Worker
    Worker <-->|Verified events and sockets| Line[PhoneRoom]
    Line -->|HTTPS call control and SDP| SFU
```

## One call

1. [The Worker](src/worker.ts) verifies the Access token and same-origin
   WebSocket request for `/api/line`. [The browser](public/room.js) creates a
   send-only microphone PeerConnection. [PhoneRoom](src/room.ts) sends its offer
   to the SFU and records the resulting publisher session and `mid` on the
   hibernating socket. Only a connected microphone signals `ready`.
2. The SIP provider calls the configured address. The Worker verifies the
   webhook over the original bytes using [the signing helper](src/access.ts).
   The room records a pending decision and schedules an alarm before the Worker
   returns `204`. That response acknowledges delivery, not acceptance.
3. [The line controller](src/line.ts) accepts the call with a snapshot of ready
   microphones. An empty line declines with `480`. A busy line checks the
   existing call first and declines a different caller with `486` if still busy.
4. A successful accept or state lookup supplies `callsIngress`. Each operator
   receives a call change notification and requests a fresh receiving session.
   The SFU offers the caller's audio. The browser answers, and the room waits
   for `/renegotiate` to succeed. The browser never chooses a remote track.
5. Each connected microphone contributes a `{sessionId, trackName}` pair to the
   mix. The room serializes replacements and keeps the request ID and full input
   set together across ambiguous results. After an attachment failure (`422`),
   it leaves the previous mix playing until the input set changes. Changing the
   mix does not change the caller's track. A muted browser sends silence on its
   existing track.

The subscriber's session ID selects the destination; the publication's session
ID and track name select the source. Each `mid` is local to its connection.
Publishing and receiving use separate connections. A receiving connection is
never reused for another caller. [The API client](src/realtime.ts) checks
individual track results as well as HTTP status.

## Reconnect

The browser releases its microphone and both connections on leave, page exit,
or a publishing or signaling failure. A lost receiving track does not release
the microphone: it can mean the caller hung up before the end notification.
Rejoin manually to publish a new session and, if a call is active, receive its
track. The line recalculates the mix on join and leave.
Operator membership belongs to the WebSocket, not the URL or a display name.

The Durable Object restores operator state from socket attachments and call
state from storage. The SFU is authoritative for call status. After an uncertain
accept, read the call before retrying the same decision. A connected webhook
alone does not provide `callsIngress`. A periodic check detects missed hangups.

## Cleanup

`sip.call_ended` and a confirmed terminal state clear the active call. The room
notifies browsers to stop playback, closes each receiving track, and keeps the
microphones ready for another call. It remembers recently ended or declined
calls for six minutes to ignore delayed events. An event for an old call cannot
close the next one.

When an operator leaves, the room closes that operator's tracks and removes the
microphone from the mix. When the last operator leaves, the room asks the SFU
to terminate the call. Alarms retry pending work. For a disconnected browser,
the room retries unconfirmed track closes for a minute, then logs a warning
and relies on SFU expiry. Unconfirmed session creation can leave a session
without a known ID; it must also expire at the SFU. The example does not
persist SDP or media.
