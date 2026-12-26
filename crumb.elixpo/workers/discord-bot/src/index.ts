/**
 * crumb-discord: the Crumb relay for Discord (elixpo/crumb.elixpo#572, per-user routing).
 *
 * The Discord bot runs on its owner's machine (`crumb discord serve`). When someone else mentions
 * or DMs it, the bot sends a `route` here, and the relay passes it to that person's own Crumb, which
 * runs the turn with their own connectors, memory and balance. The approved reply comes back the same
 * way and the owner's bot posts it. Nothing here calls a model or talks to Discord.
 *
 * - HTTP (app.ts): `GET /relay` (WebSocket) and `GET /`.
 * - CrumbRelay (relay.ts): one Durable Object per crumb.elixpo account.
 */

import { handleFetch } from "./app.ts";
import type { Env } from "./env.ts";

export { CrumbRelay } from "./relay.ts";

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },
} satisfies ExportedHandler<Env>;
