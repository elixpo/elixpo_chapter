/**
 * The public HTTP side of the relay:
 *   GET /relay   WebSocket for a Crumb (a user's device or an owner's bot), Authorization: Bearer <crumb CLI token>
 *   GET /        a short "running" note
 * Nothing else. The Discord bot runs on its owner's machine (`crumb discord serve`), not here.
 */

import { bearer, checkClaims } from "./auth.ts";
import { type Env, json } from "./env.ts";

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
  if (request.method !== "GET") return new Response("Method not allowed", { status: 405 });

  if (path === "/relay") {
    // The offline claim check runs here, so a bad token never reaches (or creates) a Durable Object.
    // The account's CrumbRelay then asks accounts.elixpo before it upgrades.
    const token = bearer(request);
    const claims = token ? checkClaims(env, token) : null;
    if (!claims) return json({ error: "invalid_crumb_authorization" }, 401);
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const headers = new Headers(request.headers);
    headers.set("x-crumb-account", claims.sub);
    const stub = env.RELAY.get(env.RELAY.idFromName(claims.sub));
    return stub.fetch(new Request("https://relay.internal/connect", { method: "GET", headers }));
  }

  if (path === "/") return new Response("Crumb relay is running.", { status: 200 });
  return new Response("Not found", { status: 404 });
}
