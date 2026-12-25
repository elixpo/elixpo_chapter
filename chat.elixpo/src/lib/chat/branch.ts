import { nanoid } from "nanoid";
import type { Part } from "@/lib/agent/events";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { type Conversation, createConversation, getMessages, parseParts, requireConversation } from "./db";

/**
 * Starts a new chat with the messages up to one of them. Artifacts are copied, so
 * changing one here leaves the first chat as it was. Files are shared: they
 * belong to the person, not to a chat.
 */
export async function branchChat(userId: string, id: string, messageId: string): Promise<Conversation> {
  const from = await requireConversation(userId, id);
  if (from.temporary) throw new HttpError(400, "A temporary chat cannot be branched.", "temporary");
  const rows = await getMessages(id);
  const end = rows.findIndex((row) => row.id === messageId);
  if (end === -1) throw new HttpError(404, "That message does not exist.", "not_found");

  const chat = await createConversation({
    userId,
    title: from.title,
    model: from.model,
    projectId: from.project_id,
    branchedFrom: from.id,
  });
  const db = await getDb();
  const artifacts = new Map<string, { id: string; version: number }>();
  const copied = rows.slice(0, end + 1).map((row) => {
    const parts = parseParts(row).map((part): Part => {
      if (part.type !== "artifact") return part;
      const { id: old, version } = part.artifact;
      const copy = artifacts.get(old) ?? { id: nanoid(12), version };
      copy.version = Math.max(copy.version, version);
      artifacts.set(old, copy);
      return { ...part, artifact: { ...part.artifact, id: copy.id } };
    });
    return { row, id: nanoid(), parts };
  });

  await db.batch([
    ...[...artifacts].flatMap(([old, copy]) => [
      db
        .prepare(
          `INSERT INTO artifacts (id, user_id, conversation_id, title, kind, language, version, created_at, updated_at)
           SELECT ?1, user_id, ?2, title, kind, language, MIN(version, ?3), created_at, updated_at
             FROM artifacts WHERE id = ?4 AND user_id = ?5`,
        )
        .bind(copy.id, chat.id, copy.version, old, userId),
      db
        .prepare(
          `INSERT INTO artifact_versions (artifact_id, version, content, created_at)
           SELECT ?1, version, content, created_at FROM artifact_versions
            WHERE artifact_id = ?2 AND version <= ?3 AND EXISTS (SELECT 1 FROM artifacts WHERE id = ?1)`,
        )
        .bind(copy.id, old, copy.version),
    ]),
    ...copied.map(({ row, id: copyId, parts }, index) =>
      db
        .prepare(
          `INSERT INTO messages (id, conversation_id, role, content, model, parts, status, created_at, parent_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          copyId,
          chat.id,
          row.role,
          row.content,
          row.model,
          JSON.stringify(parts),
          row.status,
          row.created_at,
          copied[index - 1]?.id ?? "",
        ),
    ),
  ]);
  return chat;
}

/** Where a chat was branched from. The title is null when that chat is gone. */
export async function branchOrigin(chat: Conversation): Promise<{ id: string; title: string | null } | null> {
  if (!chat.branched_from) return null;
  const row = await (await getDb())
    .prepare("SELECT title FROM conversations WHERE id = ? AND user_id = ?")
    .bind(chat.branched_from, chat.user_id)
    .first<{ title: string }>();
  return { id: chat.branched_from, title: row?.title ?? null };
}
