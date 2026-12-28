/** Bindings, variables and secrets of the crumb-discord relay Worker. See wrangler.jsonc and README.md. */

export interface Env {
  /** The crumb.elixpo D1 database (shared with the site; the site owns the migrations). */
  DB: D1Database;
  /** One CrumbRelay Durable Object per crumb.elixpo account. */
  RELAY: DurableObjectNamespace;
  /** Per-account limit on routed events (Workers rate limiting). Without it there is no limit. */
  LIMITER?: RateLimit;

  // Secret
  /** The public accounts.elixpo client id of the Crumb CLI (the site's NEXT_PUBLIC_ELIXPO_CLIENT_ID_CLI). */
  ACCOUNTS_CLI_CLIENT_ID?: string;

  // Vars
  ACCOUNTS_ORIGIN?: string;
  ACCOUNTS_CLI_AUDIENCE?: string;
  CRUMB_SITE?: string;
}

export type Json = Record<string, any>;

export const site = (env: Env) => (env.CRUMB_SITE || "https://crumb.elixpo.com").replace(/\/+$/, "");

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** Logs ids and outcomes only, never message content, drafts or tokens. */
export function log(event: string, fields: Record<string, string | number | boolean | undefined> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
