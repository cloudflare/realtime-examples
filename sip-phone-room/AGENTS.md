# SIP phone room

Keep this example to one Access-protected support line and one dial-in address.
Read `README.md` for the first call, `ARCHITECTURE.md` for ownership, and
`PRODUCTION.md` for limitations. Keep the example experimental.

- `src/worker.ts` and `src/access.ts` admit same-origin Access users and
  independently verify raw signed webhooks. Do not add an authentication
  shortcut to development or production. Keep secrets, SDP, caller details and
  raw payloads out of client assets, diagnostics, URLs, and fixtures.
- `src/line.ts` owns persistent call decisions. Reconcile uncertain answers
  and missed hangups against the SFU before admitting a new caller. Never let
  a stale event clear a different call. Keep each pending mix ID with its input
  set and preserve it across retries.
- `src/room.ts` owns hibernating sockets, membership, call notifications and
  cleanup. `src/realtime.ts` is the server-only API client. Check each track
  result. Never trust the browser to select another operator's publications.
- `public/room.js` keeps one microphone connection and a fresh receiving
  connection per caller. Complete the answer exchange before another operation
  on that session. Leave must win over pending work.

Run `npm ci` and `npm run check` here. From the repository root run
`npm run check` and `node scripts/run-blueprint-checks.mjs sip-phone-room`
for catalog, source, and browser asset validation. The offline Worker test
uses temporary keys and a simulated SFU. Do not treat it as a real call.
For an authorized deployment, verify two successive calls, mute, and final
cleanup using the README. Do not deploy or provision providers without approval.
