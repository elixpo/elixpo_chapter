import { nanoid } from "nanoid";
import { createArtifact, getArtifact } from "@/lib/agent/artifacts";
import type { ArtifactRef, Part } from "@/lib/agent/events";
import { createConversation, saveMessage } from "@/lib/chat/db";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { addresses } from "./address";
import { publicUrl, readPublished } from "./read";
import type { PublishedState } from "./types";

interface Row {
  slug: string;
  artifact_id: string;
  version: number;
  title: string;
  indexed: number;
  views: number;
  taken_down_at: number | null;
  taken_down_for: string | null;
  updated_at: number;
  kind: ArtifactRef["kind"];
  latest: number;
}

const SELECT = `SELECT p.*, a.kind, a.version AS latest FROM published p JOIN artifacts a ON a.id = p.artifact_id`;

async function view(row: Row): Promise<PublishedState> {
  return {
    slug: row.slug,
    artifactId: row.artifact_id,
    url: publicUrl(await addresses(), row.kind, row.slug),
    title: row.title,
    kind: row.kind,
    version: row.version,
    latest: row.latest,
    indexed: Boolean(row.indexed),
    views: row.views,
    takenDownFor: row.taken_down_at === null ? null : row.taken_down_for || "It broke the rules for published pages.",
    updatedAt: row.updated_at,
  };
}

export async function listPublished(userId: string): Promise<PublishedState[]> {
  const { results } = await (await getDb())
    .prepare(`${SELECT} WHERE p.user_id = ? ORDER BY p.updated_at DESC LIMIT 200`)
    .bind(userId)
    .all<Row>();
  return Promise.all(results.map(view));
}

export async function publishedState(userId: string, artifactId: string): Promise<PublishedState | null> {
  await getArtifact(userId, artifactId);
  const row = await (await getDb())
    .prepare(`${SELECT} WHERE p.artifact_id = ? AND p.user_id = ?`)
    .bind(artifactId, userId)
    .first<Row>();
  return row ? view(row) : null;
}

/** Publishes one version. A second call moves the same address to another version or changes its settings. */
export async function publish(
  userId: string,
  artifactId: string,
  change: { version?: number; indexed?: boolean },
): Promise<PublishedState> {
  const current = await publishedState(userId, artifactId);
  const artifact = await getArtifact(userId, artifactId, change.version ?? current?.version);
  const now = Date.now();
  const db = await getDb();
  const chat = await db
    .prepare("SELECT c.temporary FROM artifacts a JOIN conversations c ON c.id = a.conversation_id WHERE a.id = ?")
    .bind(artifactId)
    .first<{ temporary: number }>();
  if (chat?.temporary) {
    throw new HttpError(400, "This chat is temporary, so nothing in it can be published.", "temporary");
  }
  const { meta } = await db
    .prepare(
      `INSERT INTO published (slug, artifact_id, user_id, version, title, indexed, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT (artifact_id) DO UPDATE SET version = ?4, title = ?5, indexed = ?6, updated_at = ?7
        WHERE taken_down_at IS NULL AND user_id = ?3`,
    )
    .bind(
      nanoid(16),
      artifactId,
      userId,
      artifact.shown_version,
      artifact.title,
      (change.indexed ?? current?.indexed) ? 1 : 0,
      now,
    )
    .run();
  if (!meta.changes) {
    throw new HttpError(403, "This page was taken down, so it cannot be published again.", "taken_down");
  }
  return (await publishedState(userId, artifactId)) as PublishedState;
}

/** The address stops at once and is never used again. */
export async function unpublish(userId: string, artifactId: string): Promise<void> {
  await (await getDb())
    .prepare("DELETE FROM published WHERE artifact_id = ? AND user_id = ? AND taken_down_at IS NULL")
    .bind(artifactId, userId)
    .run();
}

const gone = () => new HttpError(404, "Nothing is published here.", "not_found");

export async function requirePublished(slug: string) {
  const page = await readPublished(await getDb(), slug);
  if (!page) throw gone();
  return page;
}

/** Puts a copy into the visitor's own account, as a chat they can go on with. */
export async function copyPublished(userId: string, slug: string): Promise<string> {
  const page = await requirePublished(slug);
  const chat = await createConversation({ userId, title: page.title, model: "balanced" });
  const artifact = await createArtifact({
    userId,
    conversationId: chat.id,
    title: page.title,
    kind: page.kind,
    language: page.language,
    content: page.content,
  });
  // The question comes first, because the model is not shown a chat that opens with a reply.
  const say = (role: "user" | "assistant", content: string, extra: Part[] = []) =>
    saveMessage({ conversationId: chat.id, role, content, parts: [{ type: "text", text: content }, ...extra] });
  await say("user", `Make me a copy of “${page.title}”.`);
  await say("assistant", "Here is your own copy. Tell me what to change.", [{ type: "artifact", artifact }]);
  return chat.id;
}

export async function reportPublished(slug: string, reason: string, note: string): Promise<void> {
  const page = await requirePublished(slug);
  await (await getDb())
    .prepare("INSERT INTO publish_reports (id, slug, title, reason, note, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(nanoid(), slug, page.title, reason, note, Date.now())
    .run();
}

export async function openReports() {
  const where = await addresses();
  const { results } = await (await getDb())
    .prepare(
      `SELECT r.id, r.slug, r.title, r.reason, r.note, r.created_at, p.taken_down_at, a.kind
       FROM publish_reports r
       LEFT JOIN published p ON p.slug = r.slug LEFT JOIN artifacts a ON a.id = p.artifact_id
      WHERE r.closed_at IS NULL ORDER BY r.created_at LIMIT 200`,
    )
    .all<{ slug: string; kind: ArtifactRef["kind"] | null; taken_down_at: number | null }>();
  return results.map(({ kind, taken_down_at, ...report }) => ({
    ...report,
    url: kind && publicUrl(where, kind, report.slug),
    state: !kind ? "unpublished" : taken_down_at ? "taken down" : "public",
  }));
}

/** Operator decisions. Each also closes the open reports about the page. */
export async function moderate(slug: string, action: "take_down" | "restore" | "dismiss", reason: string) {
  const db = await getDb();
  if (action !== "dismiss") {
    const { meta } = await db
      .prepare("UPDATE published SET taken_down_at = ?, taken_down_for = ? WHERE slug = ?")
      .bind(action === "take_down" ? Date.now() : null, action === "take_down" ? reason : null, slug)
      .run();
    if (!meta.changes) throw gone();
  }
  const closed = await db
    .prepare("UPDATE publish_reports SET closed_at = ? WHERE slug = ? AND closed_at IS NULL")
    .bind(Date.now(), slug)
    .run();
  return { reportsClosed: closed.meta.changes };
}
