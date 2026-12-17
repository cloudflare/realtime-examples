# Cloudflare Realtime Examples

Build custom audio, video, and low-latency data applications with Cloudflare
Realtime SFU and TURN.

The [Realtime SFU documentation](https://developers.cloudflare.com/realtime/sfu/)
explains the product and API primitives. Use this repository to run an
application, understand how its media and data move through Realtime, and adapt
the same architecture to your product.

## Best places to start

### Connect an embedded device

Start with [`esp32-radio/`](esp32-radio/). Follow the
[firmware-to-SFU walkthrough](esp32-radio/firmware/docs/sfu.md) through peer
ownership, SDP exchange, Opus audio, and DataChannel negotiation. It identifies
the platform and signaling boundaries to adapt for your device.

Pocket Radio is the working ESP32-S3 implementation: browsers listen to a shared
playlist, display telemetry, and control playback and the board's RGB LED.
The Worker keeps SFU credentials; a Durable Object owns authentication and the
controller lease. This experimental blueprint targets the ESP32-S3-DevKitC-1
N32R16V and requires outbound UDP. Listeners reconnect after a board restart.

### Build a custom video room

Start with [`video-room/`](video-room/). After deployment,
open one room URL in a fresh Google Chrome tab, join, then select
**Open another participant** for a second fresh tab in the same Chrome profile.
Enter different names; each participant publishes camera and microphone tracks
and receives the other participant through raw Realtime SFU sessions.

Do not use Duplicate Tab because it can copy the first tab's `sessionStorage`
identity. Separate Chrome profiles are optional only for testing distinct
Cloudflare Access identities.

The Worker holds SFU credentials and authenticates requests. A Durable Object
owns room presence, track discovery, authorization, reconnect, and cleanup,
with hibernating WebSockets sending revision-only change notifications.

### Answer a phone call in a browser

Start with [`sip-phone-room/`](sip-phone-room/). Join a shared support line,
call a number from a compatible SIP provider, and check audio in both directions.
Hang up and dial again without reloading. A Worker verifies signed webhooks
and Access identities. A Durable Object answers one call at a time and selects
which microphones the caller hears. The SIP leg uses unencrypted RTP audio.

### Run a game in a Container

Start with [`cloud-gaming/`](cloud-gaming/). It runs Freedoom in a Cloudflare
Container, publishes H.264 video and Opus audio through Realtime SFU, and sends
keyboard and mouse input upstream through DataChannels.

Cloudflare Access protects the deployed application. Each browser tab is a
separate viewer, while one tab at a time may control the game. The Worker keeps
the Realtime SFU credential, while one `GameContainer` Durable Object owns run
state, authorization, expiry, and cleanup.

### Process live video in a Worker

Start with [`video-to-jpeg/`](video-to-jpeg/). After deployment, a browser
publishes camera video through Realtime SFU. A WebSocket media adapter converts
the video to JPEG frames for processing and viewing in a Worker.

This example keeps the Realtime SFU credential on the server. Its publisher and
administrative operations still need application authorization.

### Talk to a voice agent

Start with [`pipecat-voice-agent/`](pipecat-voice-agent/). After deployment, a
browser call reaches a voice agent that runs Pipecat in a Python Durable Object.
You can interrupt its replies, and it can look up weather, Cloudflare
documentation, and web search results during the call.

Microphone audio travels through Realtime SFU, and WebSocket media adapters
carry it to and from the agent. Workers AI handles speech recognition, turn
detection, the language model, and speech synthesis. The Worker keeps the
Realtime SFU credential, and each call belongs to the browser session that
created it. A shared access code protects the deployment; replace it with an
identity provider for individual access.

### Build an AI audio pipeline

Start with [`ai-tts-stt/`](ai-tts-stt/). After deployment, one browser publishes
microphone audio for speech recognition, while generated speech is broadcast to
connected listeners.

This example keeps Realtime SFU and Workers AI credentials on the server. Its
public control and cleanup operations still need application authorization.

## Explore by goal

| Goal | Start with | What it demonstrates | Status |
| --- | --- | --- | --- |
| Connect an embedded device | [`esp32-radio/`](esp32-radio/) | Firmware peer ownership, SFU negotiation, audio and DataChannels, with server-side credentials | Experimental |
| Build a custom video room | [`video-room/`](video-room/) | Authorized publishing and subscribing, Durable Object presence, reconnect, and cleanup | Experimental |
| Connect a phone to a browser | [`sip-phone-room/`](sip-phone-room/) | Inbound SIP calls, signed webhooks, audio mixing, and hangup recovery | Experimental |
| Run cloud gaming | [`cloud-gaming/`](cloud-gaming/) | Container media publication, Access-authenticated viewing, one controlling tab, and DataChannel reliability | Experimental |
| Talk to a voice agent | [`pipecat-voice-agent/`](pipecat-voice-agent/) | Pipecat in a Python Durable Object, WebSocket media adapters, Workers AI speech, interruptions, and tools | Experimental |
| Process WebRTC video | [`video-to-jpeg/`](video-to-jpeg/) | Browser video, a Worker, a Durable Object, and a WebSocket media adapter | Experimental |
| Build speech applications | [`ai-tts-stt/`](ai-tts-stt/) | Speech recognition, generated audio, Workers AI, and bidirectional adapters | Experimental |
| Broadcast generated speech | [`tts-ws/`](tts-ws/) | An external text-to-speech provider and Realtime SFU fanout | Experimental |
| Learn media publishing | [`echo/`](echo/) | Low-level audio and video track operations | Legacy |
| Learn DataChannel delivery | [`echo-datachannels/`](echo-datachannels/) | Reliability, `waitForAck`, `canReply`, and teardown through a server boundary | Experimental |
| Learn simulcast | [`echo-simulcast/`](echo-simulcast/) | Multiple video layers and subscriber layer selection | Legacy |
| Connect a WebRTC model | [`openai-webrtc-relay/`](openai-webrtc-relay/) | Browser and model PeerConnections joined through Realtime SFU | Legacy |
| Combine Realtime SFU and TURN | [`sfu-turn-go/`](sfu-turn-go/) | Pion, TURN relay transport, and Realtime SFU DataChannels | Legacy |
| Test TURN relay transport | [`turn-go/`](turn-go/) | Two Pion PeerConnections using Cloudflare TURN | Legacy |
| Ingest and play a broadcast | [`whip-whep-server/`](whip-whep-server/) | WHIP ingest, WHEP playback, a Worker, and a Durable Object | Legacy |

The [machine-readable catalog](catalog.yaml) records difficulty, components,
credential location, demo and architecture links, measured setup time when
available, and known limitations.

## Application blueprints

Blueprints are complete application starting points. Each blueprint includes a
deployable application, an architecture diagram, browser and server code,
security boundaries, reconnect and cleanup behavior, troubleshooting, and
reproducible checks.

Start with [Pocket Radio](esp32-radio/) for embedded firmware and device
control, the [custom video room](video-room/) for browser-to-browser media,
the [cloud-gaming blueprint](cloud-gaming/) for Container-hosted media and
upstream control, or the [Pipecat voice agent](pipecat-voice-agent/) for
conversational AI audio.

Use a blueprint to:

1. Deploy the documented application.
2. Observe the intended media or data flow.
3. Inspect the Realtime SFU operations and application state.
4. Adapt the implementation while preserving its documented boundaries.

Blueprints live alongside examples as top-level application directories.
`catalog.yaml` and each application's `blueprint.yaml` identify the stronger
contract without adding another navigation level. Existing example paths remain
available; an example that grows into a blueprint can keep its current path.

## Keep credentials safe

Never place a Realtime SFU bearer token in browser source, generated browser
assets, public variables, URLs, or logs.

The application backend stores provider credentials and makes Realtime SFU API
requests. It also decides who can publish, subscribe, control resources, or
perform destructive operations. Session names, track IDs, and URLs identify
resources; they do not authorize access.

Some examples intentionally allow anonymous viewing or demo control. Each
README identifies these limitations and the boundary an application must add.

## Example status

- **Maintained**: Actively owned, current with the documented API, and covered
  by its declared checks.
- **Experimental**: A working application under active development. Review its
  known limitations before adapting it.
- **Legacy**: A focused or historical example retained for learning and
  existing links. Follow its safety warning before running it.

Status describes the repository implementation. It does not certify that an
application fits every production environment.

## For contributors and coding agents

Keep the human-facing README and `catalog.yaml` consistent. Add complete
application blueprints as top-level directories, preserve existing example
paths, and keep known limitations next to the implementation.

Run the repository checks before submitting a change:

```bash
npm ci
npm run check
```

The checks validate catalog and blueprint metadata, local documentation links,
likely credentials in source, and browser assets declared by active blueprints.
