import { authorizeOperator, verifyWebhook } from "./access";
import { PhoneRoom } from "./room";

export { PhoneRoom };

export interface Env {
  LINE: DurableObjectNamespace<PhoneRoom>;
  REALTIME_SFU_APP_ID: string;
  REALTIME_SFU_BEARER_TOKEN: string;
  SIP_CONFIG_ID: string;
  SIP_SIGNING_SECRET: string;
  CF_ACCESS_TEAM_DOMAIN: string;
  CF_ACCESS_AUD: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const webhook = url.pathname === "/webhooks/sip" && request.method === "POST";
    const join = url.pathname === "/api/line" && request.method === "GET" &&
      request.headers.get("Upgrade")?.toLowerCase() === "websocket";
    if (!webhook && !join) return new Response(null, { status: 404 });
    if (!env.REALTIME_SFU_APP_ID || !env.REALTIME_SFU_BEARER_TOKEN || !env.SIP_CONFIG_ID || !env.SIP_SIGNING_SECRET) {
      return new Response(null, { status: 503 });
    }
    try {
      if (webhook) {
        const event = await verifyWebhook(request, env);
        if (!event) return new Response(null, { status: 401 });
        await env.LINE.getByName(env.SIP_CONFIG_ID).handleSipEvent(event);
        return new Response(null, { status: 204 });
      }
      if (!await authorizeOperator(request, env)) return new Response(null, { status: 403 });
      return await env.LINE.getByName(env.SIP_CONFIG_ID).fetch(new Request(url.origin, {
        headers: { Upgrade: "websocket" },
      }));
    } catch {
      return new Response(null, { status: 503 });
    }
  },
} satisfies ExportedHandler<Env>;
