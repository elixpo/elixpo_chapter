import { nanoid } from "nanoid";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import type { ArtifactRef } from "./events";

export interface ArtifactRow {
  id: string;
  user_id: string;
  conversation_id: string;
  title: string;
  kind: ArtifactRef["kind"];
  language: string | null;
  version: number;
  created_at: number;
  updated_at: number;
}

export const ARTIFACT_KINDS: ArtifactRef["kind"][] = ["html", "markdown", "code", "svg", "mermaid", "react"];

export async function createArtifact(input: {
  userId: string;
  conversationId: string;
  title: string;
  kind: ArtifactRef["kind"];
  language?: string | null;
  content: string;
}): Promise<ArtifactRef> {
  const db = await getDb();
  const id = nanoid(12);
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO artifacts (id, user_id, conversation_id, title, kind, language, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .bind(id, input.userId, input.conversationId, input.title, input.kind, input.language ?? null, now, now),
    db
      .prepare("INSERT INTO artifact_versions (artifact_id, version, content, created_at) VALUES (?, 1, ?, ?)")
      .bind(id, input.content, now),
  ]);
  return { id, title: input.title, kind: input.kind, language: input.language, version: 1 };
}

export async function getArtifact(userId: string, id: string, version?: number) {
  const db = await getDb();
  const row = await db
    .prepare("SELECT * FROM artifacts WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<ArtifactRow>();
  if (!row) throw new HttpError(404, "That artifact does not exist.", "not_found");
  const body = await db
    .prepare("SELECT content FROM artifact_versions WHERE artifact_id = ? AND version = ?")
    .bind(id, version ?? row.version)
    .first<{ content: string }>();
  if (!body) throw new HttpError(404, "That version does not exist.", "not_found");
  return { ...row, shown_version: version ?? row.version, content: body.content };
}

/**
 * Replaces one exact passage, so a small change does not resend the document.
 * The passage must occur once; otherwise the model is told to be more specific.
 */
export function replaceOnce(content: string, oldText: string, newText: string): string {
  const first = content.indexOf(oldText);
  if (!oldText || first === -1) throw new HttpError(400, "old_text was not found in the artifact.");
  if (content.indexOf(oldText, first + 1) !== -1) {
    throw new HttpError(400, "old_text occurs more than once. Include more of the surrounding text.");
  }
  return content.slice(0, first) + newText + content.slice(first + oldText.length);
}

export async function updateArtifact(
  userId: string,
  id: string,
  change: { content?: string; oldText?: string; newText?: string; title?: string },
): Promise<ArtifactRef> {
  const current = await getArtifact(userId, id);
  const content = change.content ?? replaceOnce(current.content, change.oldText ?? "", change.newText ?? "");
  const db = await getDb();
  const version = current.version + 1;
  const title = change.title || current.title;
  const now = Date.now();
  await db.batch([
    db
      .prepare("INSERT INTO artifact_versions (artifact_id, version, content, created_at) VALUES (?, ?, ?, ?)")
      .bind(id, version, content, now),
    db
      .prepare("UPDATE artifacts SET version = ?, title = ?, updated_at = ? WHERE id = ?")
      .bind(version, title, now, id),
  ]);
  return { id, title, kind: current.kind, language: current.language, version };
}

export async function listVersions(userId: string, id: string) {
  await getArtifact(userId, id);
  const { results } = await (await getDb())
    .prepare(
      `SELECT version, created_at AS createdAt, LENGTH(content) AS size FROM artifact_versions
        WHERE artifact_id = ? ORDER BY version DESC`,
    )
    .bind(id)
    .all<{ version: number; createdAt: number; size: number }>();
  return results;
}

export async function restoreVersion(userId: string, id: string, version: number): Promise<ArtifactRef> {
  const { content } = await getArtifact(userId, id, version);
  return updateArtifact(userId, id, { content });
}

/** Every artifact of a shared chat at its latest version. Call only after checking the share. */
export async function getArtifactsForShare(conversationId: string) {
  const { results } = await (await getDb())
    .prepare(
      `SELECT a.id, a.title, a.kind, a.language, a.version, v.content FROM artifacts a
         JOIN artifact_versions v ON v.artifact_id = a.id AND v.version = a.version
        WHERE a.conversation_id = ?`,
    )
    .bind(conversationId)
    .all<ArtifactRef & { content: string }>();
  return results;
}
