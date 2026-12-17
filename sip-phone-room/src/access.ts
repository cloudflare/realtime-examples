import { createRemoteJWKSet, jwtVerify } from "jose";

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
const teamDomain = /^(?:https:\/\/)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com)\/?$/i;

export async function authorizeOperator(
  request: Request,
  env: { CF_ACCESS_TEAM_DOMAIN: string; CF_ACCESS_AUD: string },
): Promise<boolean> {
  try {
    const url = new URL(request.url);
    const site = request.headers.get("Sec-Fetch-Site");
    if (
      url.protocol !== "https:" || request.headers.get("Origin") !== url.origin ||
      (site !== null && site !== "same-origin") ||
      url.hostname === "localhost" || url.hostname.endsWith(".localhost") ||
      url.hostname === "[::1]" || /^127(?:\.\d+){3}$/.test(url.hostname)
    ) return false;

    const domain = env.CF_ACCESS_TEAM_DOMAIN?.trim().match(teamDomain)?.[1];
    const audience = env.CF_ACCESS_AUD?.trim();
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!domain || !audience || !token) return false;

    const issuer = `https://${domain.toLowerCase()}`;
    let keys = keySets.get(issuer);
    if (!keys) {
      keys = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
      keySets.set(issuer, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      issuer,
      audience,
      requiredClaims: ["exp", "sub"],
    });
    return payload.type === "app" && typeof payload.sub === "string" && payload.sub.trim() !== "";
  } catch {
    return false;
  }
}

export type SipEvent = {
  type: "sip.incoming_call" | "sip.call_connected" | "sip.call_ended";
  id: string;
  callId: string;
};

const maxBodyBytes = 16 * 1024;
const encoder = new TextEncoder();
const hex64 = /^[0-9a-f]{64}$/;

async function readSignedBytes(request: Request, prefix: Uint8Array) {
  const length = request.headers.get("Content-Length");
  if (!request.body || (length !== null && (!/^\d+$/.test(length) || Number(length) > maxBodyBytes))) {
    return null;
  }
  const bytes = new Uint8Array(prefix.byteLength + maxBodyBytes);
  bytes.set(prefix);
  let offset = prefix.byteLength;
  for await (const chunk of request.body) {
    if (offset + chunk.byteLength > bytes.byteLength) return null;
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (length !== null && Number(length) !== offset - prefix.byteLength) return null;
  return bytes.subarray(0, offset);
}

export async function verifyWebhook(
  request: Request,
  env: { REALTIME_SFU_APP_ID: string; SIP_CONFIG_ID: string; SIP_SIGNING_SECRET: string },
): Promise<SipEvent | null> {
  try {
    const id = request.headers.get("Webhook-Id");
    const timestamp = request.headers.get("Webhook-Timestamp");
    const signature = request.headers.get("Webhook-Signature");
    if (
      request.method !== "POST" || new URL(request.url).protocol !== "https:" ||
      !env.REALTIME_SFU_APP_ID?.trim() || !env.SIP_CONFIG_ID?.trim() || !hex64.test(env.SIP_SIGNING_SECRET) ||
      !id || !timestamp || !/^\d+$/.test(timestamp) || !signature || !/^v1=[0-9a-f]{64}$/.test(signature)
    ) return null;
    const seconds = Number(timestamp);
    if (!Number.isSafeInteger(seconds) || Math.abs(Date.now() / 1000 - seconds) > 300) return null;

    const prefix = encoder.encode(`${id}.${timestamp}.`);
    const bytes = await readSignedBytes(request, prefix);
    if (!bytes) return null;
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(env.SIP_SIGNING_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    );
    const digest = new Uint8Array(32);
    for (let index = 0; index < digest.length; index++) {
      const start = 3 + index * 2;
      digest[index] = Number.parseInt(signature.slice(start, start + 2), 16);
    }
    if (!(await crypto.subtle.verify("HMAC", key, digest, bytes))) return null;

    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
    const raw = decoder.decode(bytes.subarray(prefix.byteLength));
    const event: Record<string, unknown> = JSON.parse(raw);
    if (event?.id !== id || event.appId !== env.REALTIME_SFU_APP_ID || event.sipConfigId !== env.SIP_CONFIG_ID) {
      return null;
    }
    const { type, callId } = event;
    if (type !== "sip.incoming_call" && type !== "sip.call_connected" && type !== "sip.call_ended") return null;
    if (typeof callId !== "string" || !hex64.test(callId)) return null;
    return { type, id, callId };
  } catch {
    return null;
  }
}
