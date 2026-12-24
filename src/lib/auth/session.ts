import { randomToken, sha256Hex } from "@/lib/server/crypto";
import { getDb } from "@/lib/server/env";

const COOKIE = "elixpo_session";
const LIFETIME_SECONDS = 15 * 24 * 60 * 60;

export interface SessionUser {
  id: string;
  email: string;
  username: string | null;
  displayName: string;
  avatarUrl: string | null;
}

const DEV_USER: SessionUser = {
  id: "dev-user-local",
  email: "dev@elixpo.local",
  username: "dev",
  displayName: "Dev User",
  avatarUrl: null,
};

/** The local sign-in bypass can never switch on in a production build. */
const devBypass = () => process.env.NODE_ENV !== "production" && process.env.DEV_SKIP_AUTH === "true";

export function readCookie(header: string | null, name: string): string | null {
  for (const part of header?.split(";") ?? []) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

export function cookie(name: string, value: string, maxAge: number, secure: boolean): string {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
}

export async function upsertUser(user: SessionUser): Promise<{ isNew: boolean }> {
  const db = await getDb();
  const now = Date.now();
  const existing = await db.prepare("SELECT id FROM users WHERE id = ?").bind(user.id).first();
  await db
    .prepare(
      `INSERT INTO users (id, email, username, display_name, avatar_url, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET email = excluded.email, username = excluded.username, display_name = excluded.display_name,
         avatar_url = excluded.avatar_url, last_seen_at = excluded.last_seen_at`,
    )
    .bind(user.id, user.email, user.username, user.displayName, user.avatarUrl, now, now)
    .run();
  return { isNew: !existing };
}

export async function createSession(userId: string, secure: boolean): Promise<string> {
  const db = await getDb();
  const token = randomToken();
  const now = Date.now();
  await db.batch([
    db.prepare("DELETE FROM auth_sessions WHERE expires_at < ?").bind(now),
    db
      .prepare("INSERT INTO auth_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .bind(await sha256Hex(token), userId, now, now + LIFETIME_SECONDS * 1000),
  ]);
  return cookie(COOKIE, token, LIFETIME_SECONDS, secure);
}

export async function getSessionUser(cookieHeader: string | null): Promise<SessionUser | null> {
  if (devBypass()) {
    await upsertUser(DEV_USER);
    return DEV_USER;
  }
  const token = readCookie(cookieHeader, COOKIE);
  if (!token) return null;
  const row = await (await getDb())
    .prepare(
      `SELECT u.id, u.email, u.username, u.display_name, u.avatar_url
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(await sha256Hex(token), Date.now())
    .first<{
      id: string;
      email: string;
      username: string | null;
      display_name: string | null;
      avatar_url: string | null;
    }>();
  return (
    row && {
      id: row.id,
      email: row.email,
      username: row.username,
      displayName: row.display_name || row.email.split("@")[0],
      avatarUrl: row.avatar_url,
    }
  );
}

export async function endSession(cookieHeader: string | null): Promise<string> {
  const token = readCookie(cookieHeader, COOKIE);
  if (token) {
    await (await getDb())
      .prepare("DELETE FROM auth_sessions WHERE token_hash = ?")
      .bind(await sha256Hex(token))
      .run();
  }
  return cookie(COOKIE, "", 0, false);
}
