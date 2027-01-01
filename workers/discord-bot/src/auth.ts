/**
 * Checking a Crumb CLI sign-in, the same way crumb.elixpo does in lib/accounts-device.ts.
 *
 * `crumb auth login` signs in with accounts.elixpo (device flow) and sends the accounts access token
 * as `Authorization: Bearer …`. The token is accepted when:
 * 1. its claims say: type "access", our CLI client id, issuer accounts.elixpo, audience
 *    crumb.elixpo.com, not expired, and the openid/profile/email scopes (a cheap, offline check); and
 * 2. accounts.elixpo's /api/auth/me accepts it and returns the same subject with an email.
 *
 * Step 1 runs in the Worker before anything else, so a bad token never reaches a Durable Object.
 * Step 2 runs in the account's CrumbRelay, which caches a success briefly (see relay.ts).
 */

import type { Env } from "./env.ts";

export const DEVICE_SCOPES = ["openid", "profile", "email"] as const;

export interface Claims {
  aud?: string | string[];
  client_id?: string;
  exp?: number;
  iss?: string;
  scopes?: string[];
  sub?: string;
  type?: string;
}

export function bearer(request: Request): string {
  const header = request.headers.get("authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

export function decodeClaims(token: string): Claims | null {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const claims = JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    return claims && typeof claims === "object" ? (claims as Claims) : null;
  } catch {
    return null;
  }
}

const origin = (env: Env) => (env.ACCOUNTS_ORIGIN || "https://accounts.elixpo.com").replace(/\/+$/, "");

/** The offline claim check. Returns the claimed account id, or null. Unsigned: never trust it alone. */
export function checkClaims(env: Env, token: string, now = Date.now()): { sub: string; exp: number } | null {
  if (!env.ACCOUNTS_CLI_CLIENT_ID) return null; // not configured: fail closed
  const claims = decodeClaims(token);
  if (!claims) return null;
  const audiences = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  const scopes = Array.isArray(claims.scopes) ? claims.scopes : [];
  const ok = claims.type === "access"
    && claims.client_id === env.ACCOUNTS_CLI_CLIENT_ID
    && claims.iss === origin(env)
    && audiences.includes(env.ACCOUNTS_CLI_AUDIENCE || "crumb.elixpo.com")
    && typeof claims.exp === "number" && claims.exp > now / 1000
    && typeof claims.sub === "string" && claims.sub.length > 0
    && DEVICE_SCOPES.every((s) => scopes.includes(s));
  return ok ? { sub: claims.sub as string, exp: claims.exp as number } : null;
}

/** The online check: accounts.elixpo must accept the token and name the same subject. */
export async function verifyWithAccounts(env: Env, token: string, sub: string): Promise<boolean> {
  try {
    const res = await fetch(`${origin(env)}/api/auth/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    });
    if (!res.ok) return false;
    const profile = (await res.json().catch(() => null)) as { id?: string; sub?: string; email?: string } | null;
    const id = profile?.id || profile?.sub;
    return Boolean(id && id === sub && profile?.email);
  } catch {
    return false;
  }
}

/** SHA-256 of the token, hex, so the cache never holds the token itself. */
export async function tokenHash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
