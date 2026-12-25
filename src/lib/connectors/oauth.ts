import { publicUrl } from "@/lib/agent/web";
import { base64Url, decryptSecret, encryptSecret, randomToken } from "@/lib/server/crypto";
import { HttpError } from "@/lib/server/http";

/** An OAuth client at some authorization server. */
export interface OAuthClient {
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  /** The API the token is for (RFC 8707). */
  resource?: string;
}

interface Pending extends OAuthClient {
  kind: "blogs" | "mcp";
  name: string;
  address: string;
  state: string;
  verifier: string;
  redirectUri: string;
}

const TIMEOUT = 15_000;

/** Connector servers must be public and use HTTPS. Redirects are refused so a server cannot point us elsewhere. */
export function secureUrl(value: string): string {
  let url: URL;
  try {
    url = publicUrl(value);
  } catch {
    throw new HttpError(400, "Only public web addresses can be connected.", "bad_request");
  }
  if (url.protocol !== "https:") throw new HttpError(400, "The address must start with https://", "bad_request");
  return url.href;
}

export async function requestTokens(client: OAuthClient, grant: Record<string, string>) {
  const response = await fetch(client.tokenUrl, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      ...grant,
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
      ...(client.resource ? { resource: client.resource } : {}),
    }),
  });
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || typeof data?.access_token !== "string") {
    throw new Error(`Token request: HTTP ${response.status} ${String(data?.error ?? "")}`);
  }
  return {
    access: data.access_token,
    refresh: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
    // Without a lifetime the token is used until it is refused.
    expiresAt: data.expires_in ? Date.now() + Number(data.expires_in) * 1000 : Number.MAX_SAFE_INTEGER,
  };
}

/** Where to send the person, and the sealed note the callback needs. */
export async function startOAuth(input: {
  key: string;
  userId: string;
  kind: Pending["kind"];
  name: string;
  address: string;
  origin: string;
  authorizeUrl: string;
  scope?: string;
  client: OAuthClient;
}) {
  const state = randomToken(24);
  const verifier = randomToken(48);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const redirectUri = callbackUrl(input.origin);
  const url = new URL(input.authorizeUrl);
  const params = {
    response_type: "code",
    client_id: input.client.clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
    ...(input.scope ? { scope: input.scope } : {}),
    ...(input.client.resource ? { resource: input.client.resource } : {}),
  };
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  const { kind, name, address } = input;
  const pending: Pending = { ...input.client, kind, name, address, state, verifier, redirectUri };
  // Sealed for this person, so another account in the same browser cannot finish it.
  return { url: url.href, pending: await encryptSecret(input.key, JSON.stringify(pending), input.userId) };
}

export const callbackUrl = (origin: string) => `${origin}/api/connectors/callback`;

export async function finishOAuth(input: {
  key: string;
  userId: string;
  pending: string;
  code: string;
  state: string;
}) {
  const pending: Pending = JSON.parse(await decryptSecret(input.key, input.pending, input.userId));
  if (pending.state !== input.state) throw new Error("The answer does not belong to this request");
  const { tokenUrl, clientId, clientSecret, resource } = pending;
  const client = { tokenUrl, clientId, clientSecret, resource };
  const tokens = await requestTokens(client, {
    grant_type: "authorization_code",
    code: input.code,
    code_verifier: pending.verifier,
    redirect_uri: pending.redirectUri,
  });
  return { ...pending, secret: { type: "oauth" as const, ...client, ...tokens } };
}

async function metadata(url: string): Promise<Record<string, any> | null> {
  const response = await fetch(secureUrl(url), {
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT),
    headers: { Accept: "application/json" },
  }).catch(() => null);
  return response?.ok ? ((await response.json().catch(() => null)) as Record<string, any> | null) : null;
}

/** `/.well-known/<name>` goes before the path (RFC 8414, RFC 9728). */
const wellKnown = (address: string, name: string) => {
  const { origin, pathname } = new URL(address);
  return `${origin}/.well-known/${name}${pathname === "/" ? "" : pathname.replace(/\/$/, "")}`;
};

/** Finds a server's sign-in page and registers this app there, as the MCP specification describes. */
export async function discover(address: string, challenge: string | null, origin: string) {
  const { origin: host } = new URL(address);
  const named = /resource_metadata="([^"]+)"/.exec(challenge ?? "")?.[1];
  const resource =
    (named && (await metadata(named))) ||
    (await metadata(wellKnown(address, "oauth-protected-resource"))) ||
    (await metadata(`${host}/.well-known/oauth-protected-resource`));
  const issuer = secureUrl(resource?.authorization_servers?.[0] ?? host);
  const server =
    (await metadata(wellKnown(issuer, "oauth-authorization-server"))) ||
    (await metadata(wellKnown(issuer, "openid-configuration"))) ||
    (await metadata(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`));
  if (!server?.authorization_endpoint || !server.token_endpoint || !server.registration_endpoint) {
    throw new HttpError(
      400,
      "This server needs a sign-in that Elixpo cannot start. Paste an access token.",
      "needs_token",
    );
  }
  const response = await fetch(secureUrl(server.registration_endpoint), {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT),
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Elixpo Chat",
      redirect_uris: [callbackUrl(origin)],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await response.json().catch(() => null)) as { client_id?: string; client_secret?: string } | null;
  if (!response.ok || !client?.client_id) {
    throw new HttpError(400, "This server did not accept Elixpo as an app. Paste an access token.", "needs_token");
  }
  const scopes: unknown = resource?.scopes_supported;
  return {
    authorizeUrl: secureUrl(server.authorization_endpoint),
    scope: Array.isArray(scopes) ? scopes.join(" ") : undefined,
    client: {
      tokenUrl: secureUrl(server.token_endpoint),
      clientId: client.client_id,
      clientSecret: client.client_secret,
      resource: typeof resource?.resource === "string" ? resource.resource : address,
    },
  };
}
