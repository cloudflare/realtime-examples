# Before you adapt this line

This experimental example is for a dedicated test number and a trusted team.
It does not implement a contact center or isolate conversations by customer.

## Authentication

Protect the operator hostname with Cloudflare Access. The Worker validates the
Access application's signed identity token, issuer, audience, expiry, subject,
and browser origin at WebSocket upgrade. Do not expose a second unprotected
route. A missing Access configuration must prevent entry.

Only `/webhooks/sip` is public to the provider-independent Cloudflare webhook
service. Verify HMAC-SHA256 over the delivery ID, timestamp, and original body;
compare app and configuration IDs after signature verification. Reject stale
deliveries. Do not place secrets, phone numbers, audio, SDP, webhook bodies,
Access tokens, or SIP credentials in logs or URLs.

## Authorization

The Access allow policy grants every admitted identity permission to publish a
microphone and hear any caller on this one line. No browser can pick a target
session, issue an arbitrary call decision, or route a caller. The line ignores
the optional SIP destination. Use a separate configuration and access policy
per trust boundary. For multiple teams, authorize each line explicitly. A room
name, `destination`, and call ID are not authorization.

Joining enables automatic answer. Restrict the number at your provider if
caller screening is required. Let operators know that other authorized tabs can
join a call already in progress. The caller does not hear a consent prompt.

## Operational limits

- The line accepts at most 32 browser WebSockets, one active inbound caller,
  and one SFU app. Limit concurrent connections and dial attempts at the edge
  and provider. Add per-identity quotas, call duration limits, and budget alerts.
- Operators rejoin manually. WebSockets authenticate on connection; enforce
  session expiry and revocation for long-running operators in your application.
- A missed webhook, interrupted signaling operation, or failed upstream request
  can delay recovery. Monitor call state, cleanup failures and retry counts.
  Choose an escalation policy for permanent API failures and abandoned callers.
- TLS protects SIP signaling, **not** RTP audio. Confirm the media path meets
  your application's requirements before handling real conversations.
- Before rotating a webhook signing secret, drain this line or implement
  verification with both keys. Existing calls keep the URL and signing secret
  selected at admission. The sample uses one active signing secret.
- Verify calls with your own provider, including hangup, callback, busy, mute,
  lost playback, and operator departure. Offline tests are not live-call evidence.
