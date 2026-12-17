# Answer a phone call in a browser

Example status: **Experimental**

Join a shared support line, call it from a phone, and talk in both directions.
Hang up, then call again without refreshing the browser. A Cloudflare Worker
and one Durable Object coordinate the call. Realtime SFU carries the audio.

This is **one line for one team**, not a switchboard. Every connected operator
can hear and speak to the caller. The room answers automatically. Use a test
number and restrict browser access before routing calls. Signaling uses TLS,
but audio between the SIP provider and Cloudflare is **unencrypted RTP**.

## Before you start

- Use Node.js 22.19 or later, npm, Git, `curl`, `jq`, and OpenSSL.
- Use a Cloudflare account with Workers, SQLite-backed Durable Objects,
  Cloudflare Access, and a [Workers subdomain](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/).
- Create a dedicated app in **Realtime > Serverless SFU**. Save its App ID and
  App Secret on the backend. The App Secret is not a Cloudflare API token.
- Use a voice-capable phone number and a SIP provider that supports TLS over
  TCP, digest authentication, and G.711 (PCMA or PCMU) over plain RTP. You
  supply the number. Provider and Cloudflare charges can apply.
- Use a WebRTC browser with a microphone and headphones, and a separate phone.

## Prepare the Worker

```sh
git clone https://github.com/cloudflare/realtime-examples.git
cd realtime-examples/sip-phone-room
npm ci
npm run check
cp .dev.vars.example .dev.vars
chmod 600 .dev.vars
```

1. Choose a unique Worker name in `wrangler.jsonc`. With the default name,
   the hostname is `sip-phone-room.<YOUR_SUBDOMAIN>.workers.dev`. Use the
   same hostname for the site and webhook.
2. [Protect the hostname with Access](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/).
   Choose a hostname-based application, not a Worker-level policy. The line
   uses WebSockets, which Worker-level policies do not support.
   Allow only your test operators. Make the exact `/webhooks/sip` path public
   with a more specific [Bypass policy](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/#bypass-a-public-endpoint).
   Keep `/api/line` protected. The Worker checks the Access application token
   independently on every operator connection.
3. In the ignored `.dev.vars` file, enter `CF_ACCESS_TEAM_DOMAIN`
   (`<TEAM_NAME>.cloudflareaccess.com`), the application audience tag as
   `CF_ACCESS_AUD`, and the SFU app credentials as `REALTIME_SFU_APP_ID` and
   `REALTIME_SFU_BEARER_TOKEN`. Use plain values without shell commands.

## Create a SIP address

In a private terminal, set `APP_ID` and `APP_SECRET` from the same SFU app.
Set the webhook URL to the hostname you chose.
Generate the signing secret locally without printing it:

```sh
export WEBHOOK_URL="https://<YOUR_HOST>/webhooks/sip"
export SIP_SIGNING_SECRET="$(openssl rand -hex 32)"
```

Save the signing secret in `.dev.vars` using a private editor, or fill the
empty entry in a fresh file with this command:

```sh
node --input-type=module <<'NODE'
import { readFileSync, writeFileSync } from 'node:fs';
const file = readFileSync('.dev.vars', 'utf8');
const secret = process.env.SIP_SIGNING_SECRET;
if (!/^[0-9a-f]{64}$/.test(secret) || !/^SIP_SIGNING_SECRET=$/m.test(file)) {
  throw new Error('Expected a fresh signing secret and an empty entry');
}
writeFileSync('.dev.vars', file.replace(/^SIP_SIGNING_SECRET=$/m, `SIP_SIGNING_SECRET=${secret}`));
NODE
```

Create one configuration. Its **one-time password** appears in the response.
Do not record, share, or log that output.

```sh
jq -n '{name: "Support line", webhook: {url: env.WEBHOOK_URL, signingSecret: env.SIP_SIGNING_SECRET}}' |
  curl --fail-with-body "https://rtc.live.cloudflare.com/v1/apps/$APP_ID/sip/configs" \
    --header "Authorization: Bearer $APP_SECRET" \
    --header "Content-Type: application/json" \
    --data-binary @-
```

Save the returned `id` as `SIP_CONFIG_ID` in `.dev.vars`. Store the `sipUri`,
`username`, and `password` separately for your provider. Do not put the
provider password in the Worker. The address is active immediately. Wait
until the Worker is ready before routing calls. If creation times out, list
configs before retrying. Rotate credentials if you lost the password.

## Deploy and connect a number

1. Authenticate the project CLI with `npx wrangler login` if necessary.
   Check the target account with `npx wrangler whoami`. From this directory
   run `npm run deploy`. The script uploads `.dev.vars` as Worker secrets.
   Never commit the file. Make sure the six variable names do not have
   conflicting values in your shell.
2. Open the HTTPS site and sign in. Select **Join line**, allow the
   microphone, and wait for **Waiting for a call**. A local `npm run dev`
   previews the interface only. There is no local authentication bypass.
3. Configure your provider to forward the number to `sipUri` with the returned
   `username` and `password`. Keep the generated username in the address. Use
   TLS signaling, the destination hostname for TLS Server Name Indication, and
   bidirectional `RTP/AVP` audio. Do not send calls to the webhook URL.

## Test the line

1. Dial the number. Speak into the phone and listen in the browser. If autoplay
   is blocked, select **Play audio**. Speak into the browser microphone and
   listen on the phone.
2. Select **Mute** and verify the caller no longer hears you. Unmute. Another
   authorized tab can join during a call. Each operator hears the caller, not
   the other operators. The caller hears a mix of their microphones.
3. Hang up from the phone. Wait for **Waiting for a call**. Dial again without
   reloading. Verify both directions again. The operator's mute setting persists.
4. Select **Leave** in each tab. The last operator leaving ends the active call.
   Dialing an empty line should get SIP `480`. A second simultaneous call should
   get `486`. Your provider controls what the phone plays for those responses.

When signaling disconnects, sign in again if necessary and select **Retry**.
If caller playback fails, your microphone stays connected until you leave.
See [troubleshooting](TROUBLESHOOTING.md) for specific failure symptoms.

## Stop and clean up

Remove the provider route, hang up, leave the line, and check that the provider
shows no active call. Deleting the address does not disconnect existing calls.
With the same SFU app credentials, set `SIP_CONFIG_ID` to the test address ID
and remove it. A successful deletion returns HTTP `204`.

```sh
curl --fail-with-body --request DELETE \
  "https://rtc.live.cloudflare.com/v1/apps/$APP_ID/sip/configs/$SIP_CONFIG_ID" \
  --header "Authorization: Bearer $APP_SECRET" --write-out '%{http_code}\n'
unset APP_ID APP_SECRET SIP_CONFIG_ID SIP_SIGNING_SECRET WEBHOOK_URL
```

Delete only the test Worker (`npx wrangler delete`), remove its Access
applications, and remove `.dev.vars`. Release the number and delete the SFU
app only if they were dedicated to this test.

## Adapt the example

Start with the [architecture and failure handling](ARCHITECTURE.md),
[production considerations](PRODUCTION.md), and [troubleshooting checks](TROUBLESHOOTING.md).
The automated tests use simulated calls. They do not validate your provider,
Access policy, or live audio. Run the phone check before relying on your setup.
