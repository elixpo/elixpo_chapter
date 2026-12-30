import { getDb } from "@/lib/server/env";

export type ShowKind = "podcast" | "news";
export const isShowKind = (value: unknown): value is ShowKind => value === "podcast" || value === "news";

export interface ShowLine {
  speaker: string;
  text: string;
  /** Seconds from the start of the recording. */
  start: number;
}
export interface StoredFile {
  key: string;
  mime: string;
  size: number;
}
export interface ShowImage extends StoredFile {
  alt: string;
  start: number;
}

interface ShowRow {
  id: string;
  kind: ShowKind;
  day: string;
  title: string;
  summary: string;
  source_url: string;
  source_name: string;
  duration: number;
  lines: string;
  audio: string;
  images: string;
  created_at: number;
}

export type StoredShow = Omit<ShowRow, "lines" | "audio" | "images"> & {
  lines: ShowLine[];
  audio: StoredFile;
  images: ShowImage[];
};

/** What the player gets. Storage keys stay on the server. */
export interface Show {
  id: string;
  kind: ShowKind;
  day: string;
  title: string;
  summary: string;
  sourceUrl: string;
  sourceName: string;
  duration: number;
  lines: ShowLine[];
  audio: string;
  images: { url: string; alt: string; start: number }[];
}
export type ShowListing = Pick<Show, "id" | "kind" | "day" | "title" | "summary" | "duration"> & {
  image: string | null;
  sourceUrl: string;
};

const parse = (row: ShowRow): StoredShow => ({
  ...row,
  lines: JSON.parse(row.lines),
  audio: JSON.parse(row.audio),
  images: JSON.parse(row.images),
});
// The version changes when an episode is replaced, so browsers can keep files for good.
const fileUrl = (row: ShowRow, file: string | number) => `/api/shows/${row.id}/${file}?v=${row.created_at}`;

export async function findShow(id: string): Promise<StoredShow | null> {
  const row = await (await getDb()).prepare("SELECT * FROM shows WHERE id = ?").bind(id).first<ShowRow>();
  return row ? parse(row) : null;
}

/** One day's episode, or the newest. */
export async function getShow(kind: ShowKind, day?: string): Promise<Show | null> {
  const row = await (await getDb())
    .prepare("SELECT * FROM shows WHERE kind = ?1 AND (?2 IS NULL OR day = ?2) ORDER BY day DESC LIMIT 1")
    .bind(kind, day ?? null)
    .first<ShowRow>();
  if (!row) return null;
  const show = parse(row);
  return {
    id: row.id,
    kind: row.kind,
    day: row.day,
    title: row.title,
    summary: row.summary,
    sourceUrl: row.source_url,
    sourceName: row.source_name,
    duration: row.duration,
    lines: show.lines,
    audio: fileUrl(row, "audio"),
    images: show.images.map(({ alt, start }, index) => ({ url: fileUrl(row, index), alt, start })),
  };
}

export async function listShows(kind: ShowKind, limit = 30): Promise<ShowListing[]> {
  const { results } = await (await getDb())
    .prepare("SELECT * FROM shows WHERE kind = ? ORDER BY day DESC LIMIT ?")
    .bind(kind, limit)
    .all<ShowRow>();
  return results.map((row) => ({
    id: row.id,
    kind: row.kind,
    day: row.day,
    title: row.title,
    summary: row.summary,
    duration: row.duration,
    image: JSON.parse(row.images).length ? fileUrl(row, 0) : null,
    sourceUrl: row.source_url,
  }));
}
