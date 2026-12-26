import { nanoid } from "nanoid";
import { decryptSecret, encryptSecret } from "@/lib/server/crypto";
import { getDb, getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { requestTokens } from "./oauth";

export type ConnectorKind = "blogs" | "sketch" | "mcp";

/** How we get in. Encrypted at rest and never sent to the browser. */
export type Secret =
  | { type: "none" }
  | { type: "token"; token: string }
  | {
      type: "oauth";
      access: string;
      refresh?: string;
      expiresAt: number;
      tokenUrl: string;
      clientId: string;
      clientSecret?: string;
      resource?: string;
    }
  | { type: "sketch"; token: string; key: string };

export interface RemoteTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
}

export interface ConnectorRow {
  id: string;
  user_id: string;
  kind: ConnectorKind;
  name: string;
  address: string;
  secret: string;
  tools: string;
  enabled: number;
  refresh_lock_until: number;
}

const MAX_CONNECTORS = 12;

export async function connectorKey(): Promise<string> {
  const env = await getEnv();
  const key = env.CONNECTOR_ENCRYPTION_KEY || env.CLOUDINARY_CONNECTION_ENCRYPTION_KEY;
  if (!key) throw new HttpError(503, "Connectors are not switched on yet.", "not_configured");
  return key;
}

export async function listConnectors(userId: string): Promise<ConnectorRow[]> {
  const { results } = await (await getDb())
    .prepare("SELECT * FROM connectors WHERE user_id = ? ORDER BY created_at")
    .bind(userId)
    .all<ConnectorRow>();
  return results;
}

export async function getConnector(userId: string, id: string): Promise<ConnectorRow> {
  const row = await (await getDb())
    .prepare("SELECT * FROM connectors WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<ConnectorRow>();
  if (!row) throw new HttpError(404, "That connection was not found.", "not_found");
  return row;
}

/** Connecting the same place again replaces its key and tools. */
export async function saveConnector(input: {
  userId: string;
  kind: ConnectorKind;
  name: string;
  address: string;
  secret: Secret;
  tools?: RemoteTool[];
}): Promise<void> {
  const db = await getDb();
  const rows = await listConnectors(input.userId);
  const known = rows.some((row) => row.kind === input.kind && row.address === input.address);
  if (!known && rows.length >= MAX_CONNECTORS) {
    throw new HttpError(400, `You can connect up to ${MAX_CONNECTORS} apps. Disconnect one first.`, "too_many");
  }
  await db
    .prepare(
      `INSERT INTO connectors (id, user_id, kind, name, address, secret, tools, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (user_id, kind, address) DO UPDATE SET name = excluded.name, secret = excluded.secret,
         tools = excluded.tools, enabled = 1, refresh_lock_until = 0`,
    )
    .bind(
      nanoid(),
      input.userId,
      input.kind,
      input.name.slice(0, 60),
      input.address,
      await encryptSecret(await connectorKey(), JSON.stringify(input.secret), input.userId),
      JSON.stringify(input.tools ?? []),
      Date.now(),
    )
    .run();
}

const open = async (row: ConnectorRow): Promise<Secret> =>
  JSON.parse(await decryptSecret(await connectorKey(), row.secret, row.user_id));

const isFresh = (secret: Secret) => secret.type !== "oauth" || secret.expiresAt > Date.now() + 30_000;

/** The secret, with a new access token when the old one has run out. */
export async function readSecret(row: ConnectorRow): Promise<Secret> {
  const secret = await open(row);
  if (isFresh(secret) || secret.type !== "oauth") return secret;
  const again = new HttpError(401, `${row.name} needs to be connected again in Settings.`, "reconnect");
  if (!secret.refresh) throw again;

  // A refresh token may work only once, so one request spends it and the others wait.
  const db = await getDb();
  const claim = await db
    .prepare("UPDATE connectors SET refresh_lock_until = ? WHERE id = ? AND refresh_lock_until < ?")
    .bind(Date.now() + 20_000, row.id, Date.now())
    .run();
  if (!claim.meta.changes) {
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const latest = await open(await getConnector(row.user_id, row.id));
      if (isFresh(latest)) return latest;
    }
    throw again;
  }
  try {
    const latest = await open(await getConnector(row.user_id, row.id));
    if (latest.type !== "oauth" || isFresh(latest)) return latest;
    const tokens = await requestTokens(latest, { grant_type: "refresh_token", refresh_token: latest.refresh ?? "" });
    const next: Secret = { ...latest, ...tokens, refresh: tokens.refresh ?? latest.refresh };
    await db
      .prepare("UPDATE connectors SET secret = ? WHERE id = ?")
      .bind(await encryptSecret(await connectorKey(), JSON.stringify(next), row.user_id), row.id)
      .run();
    return next;
  } catch (error) {
    console.error(`Connector ${row.kind} token refresh failed`, error);
    throw again;
  } finally {
    await db.prepare("UPDATE connectors SET refresh_lock_until = 0 WHERE id = ?").bind(row.id).run();
  }
}

export async function bearer(row: ConnectorRow): Promise<string | undefined> {
  const secret = await readSecret(row);
  return secret.type === "oauth" ? secret.access : secret.type === "none" ? undefined : secret.token;
}
