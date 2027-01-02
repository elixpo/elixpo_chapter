import { nanoid } from "nanoid";
import type { Part } from "@/lib/agent/events";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { loadTree, showUpTo, versionsOf } from "./versions";

export interface Conversation {
  id: string;
  user_id: string;
  title: string;
  model: string;
  project_id: string | null;
  is_pinned: number;
  is_archived: number;
  is_shared: number;
  share_slug: string | null;
  created_at: number;
  updated_at: number;
  /** An answer came while the chat was not open. */
  unread: number;
  /** Not listed or searchable, no memory, and deleted when it ends. */
  temporary: number;
  branched_from: string | null;
  /** Only in lists: a turn is running now. */
  running?: number;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  model: string | null;
  attachments: string | null;
  parts: string | null;
  status: string;
  rating: number | null;
  created_at: number;
  parent_id: string | null;
  hidden: number;
}

export interface MessageView {
  id: string;
  role: "user" | "assistant";
  parts: Part[];
  model: string | null;
  status: string;
  rating: number | null;
  createdAt: number;
  /** Every version of this message, oldest first, when there is more than one. */
  versions?: string[];
}

export function parseParts(row: MessageRow): Part[] {
  if (row.parts) {
    try {
      return JSON.parse(row.parts) as Part[];
    } catch {
      // Fall through to the plain text copy.
    }
  }
  return row.content ? [{ type: "text", text: row.content }] : [];
}

export const messageView = (row: MessageRow): MessageView => ({
  id: row.id,
  role: row.role,
  parts: parseParts(row),
  model: row.model,
  status: row.status,
  rating: row.rating,
  createdAt: row.created_at,
});

export async function createConversation(input: {
  userId: string;
  title: string;
  model: string;
  projectId?: string | null;
  temporary?: boolean;
  branchedFrom?: string;
}): Promise<Conversation> {
  const db = await getDb();
  if (input.projectId) await requireProject(input.userId, input.projectId);
  const now = Date.now();
  const id = nanoid();
  await db
    .prepare(
      `INSERT INTO conversations (id, user_id, title, model, project_id, created_at, updated_at, temporary, branched_from)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      input.userId,
      input.title,
      input.model,
      input.projectId ?? null,
      now,
      now,
      input.temporary ? 1 : 0,
      input.branchedFrom ?? null,
    )
    .run();
  return requireConversation(input.userId, id);
}

/** Someone else's conversation reads as missing, so ids cannot be probed. */
export async function requireConversation(userId: string, id: string): Promise<Conversation> {
  const row = await (await getDb())
    .prepare("SELECT * FROM conversations WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<Conversation>();
  if (!row) throw new HttpError(404, "That chat does not exist.", "not_found");
  return row;
}

export async function listConversations(
  userId: string,
  filter: { archived?: boolean; projectId?: string } = {},
): Promise<Conversation[]> {
  const { results } = await (await getDb())
    .prepare(
      `SELECT *, EXISTS (SELECT 1 FROM runs r WHERE r.conversation_id = conversations.id AND r.status = 'running') AS running
         FROM conversations
        WHERE user_id = ?1 AND temporary = 0 AND is_archived = ?2 AND (?3 IS NULL OR project_id = ?3)
        ORDER BY is_pinned DESC, updated_at DESC LIMIT 200`,
    )
    .bind(userId, filter.archived ? 1 : 0, filter.projectId ?? null)
    .all<Conversation>();
  return results;
}

export async function updateConversation(
  userId: string,
  id: string,
  change: Partial<Pick<Conversation, "title" | "project_id" | "is_pinned" | "is_archived">>,
): Promise<Conversation> {
  const current = await requireConversation(userId, id);
  if (change.project_id) await requireProject(userId, change.project_id);
  const next = { ...current, ...change };
  await (await getDb())
    .prepare("UPDATE conversations SET title = ?, project_id = ?, is_pinned = ?, is_archived = ? WHERE id = ?")
    .bind(next.title, next.project_id, next.is_pinned, next.is_archived, id)
    .run();
  return next;
}

export async function deleteConversation(userId: string, id: string): Promise<void> {
  await requireConversation(userId, id);
  const db = await getDb();
  // Messages go first and by hand: cascaded deletes do not fire the search trigger.
  await db.batch([
    db.prepare("DELETE FROM messages WHERE conversation_id = ?").bind(id),
    db.prepare("DELETE FROM conversations WHERE id = ?").bind(id),
    // The row stays, so the day's report is not given back. What was asked goes.
    db.prepare("UPDATE research_runs SET question = '', title = '' WHERE conversation_id = ?").bind(id),
  ]);
}

export async function setShared(userId: string, id: string, shared: boolean): Promise<string | null> {
  const chat = await requireConversation(userId, id);
  if (chat.temporary) throw new HttpError(400, "A temporary chat cannot be shared.", "temporary");
  // A new link each time, so turning sharing off retires the old one for good.
  const slug = shared ? nanoid(16) : null;
  await (await getDb())
    .prepare("UPDATE conversations SET is_shared = ?, share_slug = ? WHERE id = ?")
    .bind(shared ? 1 : 0, slug, id)
    .run();
  return slug;
}

export async function getShared(slug: string): Promise<Conversation | null> {
  return (await getDb())
    .prepare("SELECT * FROM conversations WHERE share_slug = ? AND is_shared = 1")
    .bind(slug)
    .first<Conversation>();
}

/** The messages being shown. Other versions of them are left out. */
export async function getMessages(conversationId: string): Promise<MessageRow[]> {
  const { results } = await (await getDb())
    .prepare("SELECT * FROM messages WHERE conversation_id = ? AND hidden = 0 ORDER BY created_at ASC, rowid ASC")
    .bind(conversationId)
    .all<MessageRow>();
  return results;
}

/** The messages being shown, and which of them have other versions. */
export async function getMessageViews(conversationId: string): Promise<MessageView[]> {
  const [rows, tree] = await Promise.all([getMessages(conversationId), loadTree(await getDb(), conversationId)]);
  const versions = versionsOf(tree);
  return rows.map((row) => ({ ...messageView(row), versions: versions.get(row.id) }));
}

export async function saveMessage(input: {
  id?: string;
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  parts: Part[];
  model?: string;
  status?: string;
  /** The message it follows, "" for none. Left out, it follows the last one shown. */
  parentId?: string;
}): Promise<string> {
  const db = await getDb();
  const id = input.id ?? nanoid();
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO messages (id, conversation_id, role, content, model, parts, status, created_at, parent_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, COALESCE(?9, (SELECT id FROM messages
           WHERE conversation_id = ?2 AND hidden = 0 ORDER BY created_at DESC, rowid DESC LIMIT 1), ''))`,
      )
      .bind(
        id,
        input.conversationId,
        input.role,
        input.content,
        input.model ?? null,
        JSON.stringify(input.parts),
        input.status ?? "complete",
        now,
        input.parentId ?? null,
      ),
    db.prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").bind(now, input.conversationId),
  ]);
  return id;
}

/** Hides a message and what follows it, so a new version can take its place. Returns the message before it. */
export async function setAside(conversationId: string, messageId: string): Promise<string> {
  const db = await getDb();
  const node = (await loadTree(db, conversationId)).find((n) => n.id === messageId && !n.hidden && n.role === "user");
  if (!node) throw new HttpError(404, "That message does not exist.", "not_found");
  await showUpTo(db, conversationId, node.parent);
  return node.parent;
}

export async function rateMessage(userId: string, messageId: string, rating: -1 | 0 | 1) {
  const { meta } = await (await getDb())
    .prepare(
      `UPDATE messages SET rating = ? WHERE id = ? AND conversation_id IN
         (SELECT id FROM conversations WHERE user_id = ?)`,
    )
    .bind(rating, messageId, userId)
    .run();
  if (!meta.changes) throw new HttpError(404, "That message does not exist.", "not_found");
}

export interface SearchHit {
  conversation_id: string;
  title: string;
  snippet: string;
}

/** Each word becomes a quoted prefix, so no input can break the FTS syntax. */
export function ftsQuery(input: string): string {
  return (input.match(/[\p{L}\p{N}_]+/gu) ?? [])
    .slice(0, 12)
    .map((word) => `"${word}"*`)
    .join(" ");
}

export async function searchMessages(userId: string, query: string): Promise<SearchHit[]> {
  const match = ftsQuery(query);
  if (!match) return [];
  const { results } = await (await getDb())
    .prepare(
      `SELECT s.conversation_id, c.title, snippet(message_search, 0, '', '', ' … ', 18) AS snippet
         FROM message_search s JOIN conversations c ON c.id = s.conversation_id
         JOIN messages m ON m.id = s.message_id
        WHERE message_search MATCH ? AND s.user_id = ? AND m.hidden = 0 AND c.temporary = 0 ORDER BY rank LIMIT 60`,
    )
    .bind(match, userId)
    .all<SearchHit>();
  const seen = new Set<string>();
  return results.filter((hit) => !seen.has(hit.conversation_id) && seen.add(hit.conversation_id)).slice(0, 20);
}

export interface Project {
  id: string;
  user_id: string;
  name: string;
  description: string;
  instructions: string;
  created_at: number;
  updated_at: number;
}

export async function requireProject(userId: string, id: string): Promise<Project> {
  const row = await (await getDb())
    .prepare("SELECT * FROM projects WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<Project>();
  if (!row) throw new HttpError(404, "That project does not exist.", "not_found");
  return row;
}
