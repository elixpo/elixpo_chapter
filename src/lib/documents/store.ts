import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import type { AssetRow } from "@/lib/server/storage";
import {
  cleanText,
  DOCUMENT_LIMITS,
  type DocumentPage,
  type DocumentText,
  documentType,
  linesOf,
  splitText,
  UNITS,
  type Unit,
} from "./shared";

/** A file up to this long goes into the prompt whole. A longer one is searched. */
export const WHOLE_FILE = 60_000;
/** A page up to a quarter longer than this stays in one part. */
const PART = 2200;

export interface DocumentRow {
  asset_id: string;
  user_id: string;
  unit: Unit;
  pages: number;
  chars: number;
  scanned: number;
  note: string;
  embed_model: string | null;
  created_at: number;
}

export interface PartRow {
  asset_id: string;
  seq: number;
  page: number;
  label: string;
  text: string;
}

const refuse = () => new HttpError(400, "The text of this file did not arrive in a usable form.", "bad_file");

/** Checks the text a browser read out of a file. It is that person's own data, but its shape is not trusted. */
export function checkDocument(value: unknown): DocumentText {
  const raw = value as Partial<DocumentText> | null;
  if (!raw || !UNITS.includes(raw.unit as Unit) || !Array.isArray(raw.pages)) throw refuse();
  if (!raw.pages.length || raw.pages.length > DOCUMENT_LIMITS.pages) throw refuse();
  let characters = 0;
  const pages = raw.pages.map((page: Partial<DocumentPage> | null, index): DocumentPage => {
    if (typeof page?.label !== "string" || typeof page.text !== "string") throw refuse();
    characters += page.text.length;
    const label = cleanText(page.label).replace(/\s+/g, " ").trim().slice(0, 120);
    return { page: index + 1, label: label || String(index + 1), text: cleanText(page.text) };
  });
  if (characters > DOCUMENT_LIMITS.characters * 1.05) {
    throw new HttpError(413, "There is too much text in this file. Split it and attach the parts.", "too_large");
  }
  const scanned = Math.trunc(Number(raw.scanned)) || 0;
  return {
    unit: raw.unit as Unit,
    pages,
    scanned: Math.min(Math.max(scanned, 0), DOCUMENT_LIMITS.scanned),
    note: typeof raw.note === "string" ? cleanText(raw.note).replace(/\s+/g, " ").slice(0, 300) : "",
  };
}

export async function saveDocument(userId: string, assetId: string, input: DocumentText): Promise<DocumentRow> {
  const db = await getDb();
  const row: DocumentRow = {
    asset_id: assetId,
    user_id: userId,
    unit: input.unit,
    pages: input.pages.length,
    chars: input.pages.reduce((n, page) => n + page.text.length, 0),
    scanned: input.scanned,
    note: input.note,
    embed_model: null,
    created_at: Date.now(),
  };
  const parts = input.pages.flatMap(({ page, label, text }) =>
    // An empty page keeps its row, so page numbers have no gaps.
    (text ? splitText(text, PART) : [""]).map((part) => [page, label, part] as const),
  );
  const insert = db.prepare(
    `INSERT OR REPLACE INTO document_parts (asset_id, seq, user_id, page, label, text)
     SELECT ?1, ?3 + key, ?2, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
       FROM json_each(?4)`,
  );
  // D1 takes at most 2 MB in one value, so the parts travel in groups.
  let group: (typeof parts)[number][] = [];
  let size = 0;
  let start = 0;
  const flush = async () => {
    if (group.length) await insert.bind(assetId, userId, start, JSON.stringify(group)).run();
    start += group.length;
    group = [];
    size = 0;
  };
  for (const part of parts) {
    if (size + part[2].length > 300_000) await flush();
    group.push(part);
    size += part[2].length;
  }
  await flush();
  // Written last: a document row means that every part is there.
  await db
    .prepare(
      `INSERT OR REPLACE INTO documents (asset_id, user_id, unit, pages, chars, scanned, note, embed_model, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(...Object.values(row))
    .run();
  return row;
}

export async function getDocument(userId: string, assetId: string): Promise<DocumentRow | null> {
  return (await getDb())
    .prepare("SELECT * FROM documents WHERE asset_id = ? AND user_id = ?")
    .bind(assetId, userId)
    .first<DocumentRow>();
}

/** The document of a file. Text files get theirs the first time it is needed. */
export async function ensureDocument(asset: AssetRow): Promise<DocumentRow> {
  const known = await getDocument(asset.user_id, asset.id);
  if (known) return known;
  if (documentType(asset.mime) || !asset.text_content) {
    throw new HttpError(404, "The text of this file is not available. Attach it again.", "not_found");
  }
  return saveDocument(asset.user_id, asset.id, {
    unit: "lines",
    pages: linesOf(cleanText(asset.text_content)),
    scanned: 0,
    note: "",
  });
}

/** Whole pages in order, from one page to another. */
export async function readPages(userId: string, assetId: string, from: number, to: number): Promise<DocumentPage[]> {
  const { results } = await (await getDb())
    .prepare(
      `SELECT page, label, text FROM document_parts
        WHERE asset_id = ? AND user_id = ? AND page BETWEEN ? AND ? ORDER BY seq`,
    )
    .bind(assetId, userId, from, to)
    .all<DocumentPage>();
  const pages: DocumentPage[] = [];
  for (const part of results) {
    const last = pages[pages.length - 1];
    if (last?.page === part.page) last.text += part.text;
    else pages.push({ ...part });
  }
  return pages;
}

export async function pageLabels(userId: string, assetId: string): Promise<string[]> {
  const { results } = await (await getDb())
    .prepare("SELECT DISTINCT page, label FROM document_parts WHERE asset_id = ? AND user_id = ? ORDER BY page")
    .bind(assetId, userId)
    .all<{ label: string }>();
  return results.map((row) => row.label);
}

/** What the model is told about one file. */
export interface FileView {
  id: string;
  name: string;
  /** The whole text, or null when it must be searched. */
  text: string | null;
  /** The first lines of a file that is not shown whole. */
  start: string;
  size: string;
  note: string;
}

const SIZE: Record<Unit, string> = {
  page: "pages",
  slide: "slides",
  sheet: "blocks of rows",
  part: "parts",
  lines: "blocks of lines",
};

/** Loads files for the prompt, whole while they fit in `budget`. Give the most important first. */
export async function viewFiles(assets: AssetRow[], budget: number, each = WHOLE_FILE): Promise<Map<string, FileView>> {
  const views = new Map<string, FileView>();
  let left = budget;
  for (const asset of assets) {
    const view: FileView = { id: asset.id, name: asset.name, text: null, start: "", size: "", note: "" };
    views.set(asset.id, view);
    const plain = asset.text_content;
    if (plain !== null && plain.length <= Math.min(each, left)) {
      view.text = plain;
      left -= plain.length;
      continue;
    }
    const document = await ensureDocument(asset).catch(() => null);
    if (!document) {
      view.text = "(No text could be read from this file.)";
      continue;
    }
    view.size = `${document.pages} ${SIZE[document.unit]}`;
    view.note = [document.note, document.scanned ? `${document.scanned} pages were read from their picture.` : ""]
      .filter(Boolean)
      .join(" ");
    const whole = document.chars <= Math.min(each, left);
    const pages = await readPages(asset.user_id, asset.id, 1, whole ? document.pages : 2);
    const text = pages.map((page) => `[${page.label}]\n${page.text}`).join("\n\n");
    if (whole) {
      view.text = text;
      left -= text.length;
    } else view.start = text.slice(0, 1200);
  }
  return views;
}

/** One attached file as it stands in the prompt. */
export function fileText(view: FileView, title: string): string {
  const note = view.note ? `\n(${view.note})` : "";
  if (view.text !== null) return `[${title} "${view.name}"]${note}\n${view.text}`;
  return (
    `[${title} "${view.name}", file_id=${view.id}, ${view.size}. It is too long to show here. ` +
    `Use search_files and read_file_pages to read it before you answer about it.]${note}\nIt starts with:\n${view.start}`
  );
}
