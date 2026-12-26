// Imported by the Worker entry too, so it takes the database and uses no "@/" paths.

/**
 * Messages form a tree, so an edit or a second answer sits beside the first one.
 * The path being shown has hidden = 0; everything else in the chat has hidden = 1.
 * Reading, sharing and searching a chat only look at that flag.
 */
export interface TreeNode {
  id: string;
  /** The message before it, or "" for the first. */
  parent: string;
  role: string;
  hidden: number;
}

export async function loadTree(db: D1Database, conversationId: string): Promise<TreeNode[]> {
  const { results } = await db
    .prepare(
      "SELECT id, parent_id, role, hidden FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
    )
    .bind(conversationId)
    .all<{ id: string; parent_id: string | null; role: string; hidden: number }>();
  return results.map((row, index) => ({
    id: row.id,
    // Chats from before versions have no parents: each message follows the row before it.
    parent: row.parent_id ?? results[index - 1]?.id ?? "",
    role: row.role,
    hidden: row.hidden,
  }));
}

/** The path through one message: up to the first, and down through the newest replies. */
export function pathThrough(tree: TreeNode[], id: string): string[] {
  const byId = new Map(tree.map((node) => [node.id, node]));
  const path: string[] = [];
  for (let node = byId.get(id); node && !path.includes(node.id); node = byId.get(node.parent)) path.unshift(node.id);
  if (!path.length) return path;
  while (true) {
    const next = tree.findLast((node) => node.parent === path[path.length - 1]);
    if (!next || path.includes(next.id)) return path;
    path.push(next.id);
  }
}

/** For each message with other versions: all of them, oldest first. */
export function versionsOf(tree: TreeNode[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const node of tree) {
    const key = `${node.role} ${node.parent}`;
    groups.set(key, [...(groups.get(key) ?? []), node.id]);
  }
  const out = new Map<string, string[]>();
  for (const ids of groups.values()) if (ids.length > 1) for (const id of ids) out.set(id, ids);
  return out;
}

const show = (db: D1Database, conversationId: string, ids: string[]) =>
  db
    .prepare(
      `UPDATE messages SET hidden = CASE WHEN id IN (SELECT value FROM json_each(?1)) THEN 0 ELSE 1 END
        WHERE conversation_id = ?2`,
    )
    .bind(JSON.stringify(ids), conversationId)
    .run();

/** Makes the path through a message the one that is shown. False when there is no such message. */
export async function showPath(db: D1Database, conversationId: string, messageId: string): Promise<boolean> {
  const path = pathThrough(await loadTree(db, conversationId), messageId);
  if (path.length) await show(db, conversationId, path);
  return path.length > 0;
}

/** Shows the chat up to a message and hides what follows. "" hides everything. */
export async function showUpTo(db: D1Database, conversationId: string, messageId: string): Promise<void> {
  const path = messageId ? pathThrough(await loadTree(db, conversationId), messageId) : [];
  await show(db, conversationId, path.slice(0, path.indexOf(messageId) + 1));
}
