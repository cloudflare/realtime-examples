# Troubleshoot the support line

Compare one call at a time. Note UTC times, safe operation names, HTTP and SIP
status codes, and connection states. Do not share numbers, raw messages, SDP,
signatures, or credentials.

| Symptom | Check next |
| --- | --- |
| Join fails | Use the deployed HTTPS hostname, not localhost. Check microphone permission, the hostname-based Access policy, team domain and audience. The WebSocket upgrade to `/api/line` should return `101`. |
| No incoming webhook | Check that the number dials the full address over TLS. If TLS fails before SIP, confirm the provider uses `sip.rtc.live.cloudflare.com` as its TLS server name. Some outbound Plivo routes have sent a different server name. |
| The provider repeatedly receives `401` | One digest challenge is normal. Verify the SIP username and current provider password, not the App Secret. |
| Webhook returns an HTML sign-in page or redirect | Bypass Access only for `/webhooks/sip`. Keep the line's WebSocket protected. |
| Webhook returns HTTP `401` | Match the app ID, SIP configuration ID, signing secret and original signed body. Do not hex-decode the signing secret. |
| `480` or `486` | Wait for a connected microphone before dialing. A second call is busy while the first is active. If busy persists, inspect the stored call's state with the SFU call API. |
| Phone is silent | Check microphone mute and outbound audio statistics. A requested mix is not proof it was installed. After a failed mix update, leave and rejoin to publish a new microphone. The last operator leaving ends the call. |
| Browser is silent | Check playback permission and **Play audio**, the receiving PeerConnection, and its inbound audio statistics. If no packets arrive, check caller RTP, `callsIngress`, and the receiving answer. A receiver failure does not stop your microphone. Mute or leave if needed. |
| The call drops after answer | Check that the provider acknowledges the SIP answer. Confirm at least one operator stayed connected. |
| Call ends but the browser stays busy | Keep the Worker and original webhook available. The line also checks the call state periodically. Check the SFU app credentials if state checks fail. |

For the call flow and retry behavior, see [architecture](ARCHITECTURE.md).
