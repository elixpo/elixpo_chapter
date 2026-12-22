import { destroyFolder } from "./cloudinary";
import { disconnect } from "./cloudinary-connection";
import { getEnv } from "./env";
import { userFolder } from "./storage";

/** Erases everything held for a user: files first, then every row. */
export async function eraseUser(userId: string): Promise<void> {
  const env = await getEnv();
  const stored = await env.DB.prepare("SELECT 1 FROM assets WHERE user_id = ? AND storage = 'platform' LIMIT 1")
    .bind(userId)
    .first();
  if (stored) await destroyFolder(`${userFolder(userId)}/`);
  // Files in the person's own Cloudinary are theirs; only our access to them ends.
  await disconnect(userId);

  const byUser = (table: string) => env.DB.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(userId);
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM messages WHERE conversation_id IN (SELECT id FROM conversations WHERE user_id = ?)",
    ).bind(userId),
    byUser("artifacts"),
    byUser("runs"),
    byUser("assets"),
    byUser("image_generations"),
    byUser("conversation_pins"),
    byUser("conversations"),
    byUser("projects"),
    byUser("memories"),
    byUser("usage_ledger"),
    byUser("entitlements"),
    byUser("auth_sessions"),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
}
