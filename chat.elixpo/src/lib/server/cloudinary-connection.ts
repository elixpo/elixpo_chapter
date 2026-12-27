import { type CloudAccount, verifyAccount } from "./cloudinary";
import { decryptSecret, encryptSecret, randomToken } from "./crypto";
import { getDb, getEnv } from "./env";
import { HttpError } from "./http";

/**
 * A person's own Cloudinary, connected with OAuth. The flow, scopes and token
 * rotation match blogs.elixpo (lib/cloudinaryOAuth.js, lib/cloudinaryConnections.js).
 */

const SCOPE = "openid offline_access asset_management upload";
const now = () => Math.floor(Date.now() / 1000);

export const isCloudName = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 255 && /^[a-z0-9][a-z0-9_-]*$/i.test(value);

interface Row {
  user_id: string;
  cloud_name: string;
  enabled: number;
  access_token_encrypted: string;
  refresh_token_encrypted: string;
  access_token_expires_at: number;
  refresh_lock_until: number;
}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in?: number;
  [key: string]: unknown;
}

const oauthBase = async () => (await getEnv()).CLOUDINARY_BASE_URL || "https://oauth.cloudinary.com";
const redirectUri = (origin: string) => `${origin}/api/integrations/cloudinary/callback`;

async function settings() {
  const env = await getEnv();
  const id = env.CLOUDINARY_OAUTH_CLIENT_ID;
  const secret = env.CLOUDINARY_OAUTH_CLIENT_SECRET;
  const key = env.CLOUDINARY_CONNECTION_ENCRYPTION_KEY;
  return id && secret && key ? { id, secret, key } : null;
}

export const connectionsAvailable = async () => Boolean(await settings());

async function required() {
  const found = await settings();
  if (!found) throw new HttpError(503, "Connecting your own Cloudinary is not switched on yet.", "not_configured");
  return found;
}

async function post(path: "token" | "revoke", params: Record<string, string>): Promise<Response> {
  const { id, secret } = await required();
  return fetch(`${await oauthBase()}/oauth2/${path}`, {
    method: "POST",
    headers: { Authorization: `Basic ${btoa(`${id}:${secret}`)}`, Accept: "application/json" },
    body: new URLSearchParams(params),
  });
}

async function requestTokens(
  params: Record<string, string>,
): Promise<Required<Pick<Tokens, "refresh_token">> & Tokens> {
  const response = await post("token", params);
  const data = (await response.json().catch(() => null)) as Tokens | null;
  if (!response.ok || !data?.access_token) throw new Error(`Cloudinary token request: HTTP ${response.status}`);
  if (!data.refresh_token) throw new Error("Cloudinary sent no refresh token");
  return data as Required<Pick<Tokens, "refresh_token">> & Tokens;
}

export async function startConnection(origin: string) {
  const { id } = await required();
  const state = randomToken(24);
  const params = new URLSearchParams({
    response_type: "code",
    client_id: id,
    redirect_uri: redirectUri(origin),
    scope: SCOPE,
    state,
  });
  return { url: `${await oauthBase()}/oauth2/auth?${params}`, state };
}

const claims = (token?: string): any => {
  try {
    return JSON.parse(atob((token ?? "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
};
const cloudIn = (value: any): string | undefined =>
  value?.cloud_name ?? value?.ext?.cloud_name ?? value?.product_environment?.cloud_name;

async function cloudNameFrom(tokens: Tokens): Promise<string | undefined> {
  const direct = cloudIn(tokens) ?? cloudIn(claims(tokens.access_token)) ?? cloudIn(claims(tokens.id_token));
  if (direct) return direct;
  const response = await fetch(`${await oauthBase()}/userinfo`, {
    headers: { Authorization: `Bearer ${tokens.access_token}`, Accept: "application/json" },
  });
  return response.ok ? cloudIn(await response.json()) : undefined;
}

export class UnknownCloudError extends Error {}

/**
 * Finishes the connection. Some grants leave out the cloud name, so the person
 * can type it; that is safe because the token is then checked against it.
 */
export async function completeConnection(input: { userId: string; code: string; origin: string; cloudName?: string }) {
  const { key } = await required();
  const tokens = await requestTokens({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: redirectUri(input.origin),
  });
  try {
    const cloudName = (await cloudNameFrom(tokens)) ?? input.cloudName;
    if (!isCloudName(cloudName)) throw new UnknownCloudError("Cloudinary did not name the product environment");
    await verifyAccount({ cloudName, oauthToken: tokens.access_token });
    await (await getDb())
      .prepare(
        `INSERT INTO cloudinary_connections (user_id, cloud_name, enabled, access_token_encrypted,
           refresh_token_encrypted, access_token_expires_at, refresh_lock_until, created_at, updated_at)
         VALUES (?, ?, 1, ?, ?, ?, 0, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET cloud_name = excluded.cloud_name, enabled = 1,
           access_token_encrypted = excluded.access_token_encrypted,
           refresh_token_encrypted = excluded.refresh_token_encrypted,
           access_token_expires_at = excluded.access_token_expires_at, refresh_lock_until = 0,
           updated_at = excluded.updated_at`,
      )
      .bind(
        input.userId,
        cloudName,
        await encryptSecret(key, tokens.access_token, input.userId),
        await encryptSecret(key, tokens.refresh_token, input.userId),
        now() + (Number(tokens.expires_in) || 300),
        now(),
        now(),
      )
      .run();
  } catch (error) {
    await post("revoke", { token: tokens.refresh_token }).catch(() => {});
    throw error;
  }
}

const load = async (userId: string) =>
  (await getDb()).prepare("SELECT * FROM cloudinary_connections WHERE user_id = ?").bind(userId).first<Row>();

const isFresh = (row: Row) => row.access_token_expires_at > now() + 30;

/** Refresh tokens work once, so only one request may spend it; the others wait for the result. */
async function refresh(row: Row): Promise<Row> {
  const db = await getDb();
  const claimed = await db
    .prepare("UPDATE cloudinary_connections SET refresh_lock_until = ? WHERE user_id = ? AND refresh_lock_until < ?")
    .bind(now() + 30, row.user_id, now())
    .run();
  if (!claimed.meta.changes) {
    for (let attempt = 0; attempt < 12; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const latest = await load(row.user_id);
      if (latest && isFresh(latest)) return latest;
    }
    throw new Error("Cloudinary token refresh did not finish");
  }
  try {
    const { key } = await required();
    // Another request may have finished between our read and the claim.
    const latest = (await load(row.user_id)) ?? row;
    if (!isFresh(latest)) {
      const tokens = await requestTokens({
        grant_type: "refresh_token",
        refresh_token: await decryptSecret(key, latest.refresh_token_encrypted, row.user_id),
      });
      latest.access_token_encrypted = await encryptSecret(key, tokens.access_token, row.user_id);
      latest.refresh_token_encrypted = await encryptSecret(key, tokens.refresh_token, row.user_id);
      latest.access_token_expires_at = now() + (Number(tokens.expires_in) || 300);
      await db
        .prepare(
          `UPDATE cloudinary_connections SET access_token_encrypted = ?, refresh_token_encrypted = ?,
             access_token_expires_at = ?, updated_at = ? WHERE user_id = ?`,
        )
        .bind(
          latest.access_token_encrypted,
          latest.refresh_token_encrypted,
          latest.access_token_expires_at,
          now(),
          row.user_id,
        )
        .run();
    }
    return latest;
  } finally {
    await db
      .prepare("UPDATE cloudinary_connections SET refresh_lock_until = 0 WHERE user_id = ?")
      .bind(row.user_id)
      .run();
  }
}

/** The connected account, ready to use. Null when there is none, or when it is switched off. */
export async function connectedAccount(
  userId: string,
  options: { includeDisabled?: boolean } = {},
): Promise<CloudAccount | null> {
  let row = await load(userId);
  if (!row || (!row.enabled && !options.includeDisabled)) return null;
  try {
    const { key } = await required();
    if (!isFresh(row)) row = await refresh(row);
    return { cloudName: row.cloud_name, oauthToken: await decryptSecret(key, row.access_token_encrypted, userId) };
  } catch (error) {
    console.error("Connected Cloudinary unavailable", error);
    throw new HttpError(
      502,
      "Your Cloudinary connection has stopped working. Reconnect it in Settings, or switch to Elixpo storage.",
      "storage_unavailable",
    );
  }
}

export async function connectionStatus(userId: string) {
  const [available, row] = [await connectionsAvailable(), await load(userId)];
  return { available, connected: Boolean(row), enabled: Boolean(row?.enabled), cloudName: row?.cloud_name ?? null };
}

export async function setConnectionEnabled(userId: string, enabled: boolean): Promise<void> {
  const { meta } = await (await getDb())
    .prepare("UPDATE cloudinary_connections SET enabled = ?, updated_at = ? WHERE user_id = ?")
    .bind(enabled ? 1 : 0, now(), userId)
    .run();
  if (!meta.changes) throw new HttpError(404, "Connect your Cloudinary first.", "not_found");
}

/** Gives up our access. Files already in the person's Cloudinary stay there. */
export async function disconnect(userId: string): Promise<void> {
  const row = await load(userId);
  if (!row) return;
  try {
    const { key } = await required();
    await post("revoke", { token: await decryptSecret(key, row.refresh_token_encrypted, userId) });
  } catch (error) {
    // Forgetting the tokens still ends our access; they can also revoke it at Cloudinary.
    console.error("Cloudinary token revocation failed", error);
  }
  await (await getDb()).prepare("DELETE FROM cloudinary_connections WHERE user_id = ?").bind(userId).run();
}
