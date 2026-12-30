/** What a visitor may read. This is the only query behind a public address. Also used by the Worker. */
import type { ArtifactRef } from "../agent/events";
import { isRunning } from "./frame";

export interface PublishedPage {
  slug: string;
  title: string;
  kind: ArtifactRef["kind"];
  language: string | null;
  content: string;
  indexed: number;
  updated_at: number;
}

export const isSlug = (value: string) => /^[\w-]{16}$/.test(value);

/** The published version, or null when it was never published, was unpublished or was taken down. */
export async function readPublished(db: D1Database, slug: string): Promise<PublishedPage | null> {
  if (!isSlug(slug)) return null;
  return db
    .prepare(
      `SELECT p.slug, p.title, p.indexed, p.updated_at, a.kind, a.language, v.content
         FROM published p
         JOIN artifacts a ON a.id = p.artifact_id AND a.user_id = p.user_id
         JOIN artifact_versions v ON v.artifact_id = p.artifact_id AND v.version = p.version
        WHERE p.slug = ? AND p.taken_down_at IS NULL`,
    )
    .bind(slug)
    .first<PublishedPage>();
}

/** Counts a page load. Nothing about the visitor is read apart from whether it calls itself a robot. */
export async function countView(db: D1Database, slug: string, userAgent: string | null): Promise<void> {
  if (!userAgent || /bot|crawl|spider|preview|slurp|facebookexternalhit/i.test(userAgent)) return;
  await db.prepare("UPDATE published SET views = views + 1 WHERE slug = ?").bind(slug).run();
}

/**
 * The separate address for pages that run code, or null. It must not be the
 * app's own host or related to it by name, since cookies can cross that line.
 */
export function pagesOrigin(env: { PUBLISHED_ORIGIN?: string; APP_URL?: string }): string | null {
  if (!env.PUBLISHED_ORIGIN) return null;
  try {
    const pages = new URL(env.PUBLISHED_ORIGIN);
    const app = new URL(env.APP_URL ?? "https://chat.elixpo.com");
    const local = pages.hostname === "localhost" || pages.hostname === "127.0.0.1";
    const related =
      pages.host === app.host ||
      pages.hostname === app.hostname ||
      app.hostname.endsWith(`.${pages.hostname}`) ||
      pages.hostname.endsWith(`.${app.hostname}`);
    if (!related && (pages.protocol === "https:" || local)) return pages.origin;
  } catch {
    // Reported below.
  }
  console.error("PUBLISHED_ORIGIN must be an https address on another host than the app. It is ignored.");
  return null;
}

export function publicUrl(
  env: { PUBLISHED_ORIGIN?: string; APP_URL?: string },
  kind: ArtifactRef["kind"],
  slug: string,
) {
  const pages = isRunning(kind) ? pagesOrigin(env) : null;
  return pages ? `${pages}/${slug}` : `${env.APP_URL ?? "https://chat.elixpo.com"}/p/${slug}`;
}

/** One or two plain sentences for link previews. */
export function describePage(page: Pick<PublishedPage, "kind" | "content" | "language">): string {
  if (page.kind === "markdown") {
    const text = page.content
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/^#.*$/gm, " ")
      .replace(/^\s*(\||[-*_]{3,}).*$/gm, " ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*(>|[-*+]|\d+\.)\s+/gm, "")
      .replace(/[*_`~]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (text) return text.length > 200 ? `${text.slice(0, 197).replace(/\s+\S*$/, "")}...` : text;
  }
  const what = {
    markdown: "A document",
    code: page.language ? `Code in ${page.language}` : "Code",
    svg: "A drawing",
    mermaid: "A diagram",
    html: "A small web app",
    react: "A small web app",
  }[page.kind];
  return `${what} made with Elixpo Chat.`;
}
