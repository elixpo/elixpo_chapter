import { withFallback } from "@/lib/agent/pollinations";
import type { Plan } from "@/lib/billing/plans";
import { recordUsage, requireCredits } from "@/lib/billing/usage";
import { type CatalogModel, findModel } from "@/lib/models/catalog";
import { getModels, modelsForTask } from "@/lib/models/registry";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { EMBED_BATCH, embed, similarity } from "./embed";
import type { DocumentRow, PartRow } from "./store";

export interface SearchContext {
  userId: string;
  plan: Plan;
  runId?: string;
  signal?: AbortSignal;
  addCredits?: (credits: number) => void;
}

async function charge(ctx: SearchContext, model: CatalogModel, inputTokens: number) {
  const usage = { inputTokens };
  const credits = await recordUsage({ userId: ctx.userId, kind: "text", model, usage, runId: ctx.runId });
  ctx.addCredits?.(credits);
}

/** Parts indexed in one request, so a long file never keeps one open for long. */
const STEP = EMBED_BATCH * 2;

export interface IndexProgress {
  done: boolean;
  page: number;
  pages: number;
}

/** Indexes the next few parts of a file. Call it until `done`. */
export async function indexStep(ctx: SearchContext, document: DocumentRow): Promise<IndexProgress> {
  const db = await getDb();
  // The first step may fall back to another model. After that the file stays with the one that worked.
  const route = document.embed_model
    ? [findModel(await getModels(), document.embed_model)].filter((m) => m !== undefined)
    : await modelsForTask("embedding");
  if (!route.length) throw new HttpError(503, "Files cannot be indexed right now.", "no_model");
  const { results } = await db
    .prepare(
      `SELECT asset_id, seq, page, label, text FROM document_parts
        WHERE asset_id = ? AND user_id = ? AND vector IS NULL AND text <> '' ORDER BY seq LIMIT ?`,
    )
    .bind(document.asset_id, ctx.userId, STEP + 1)
    .all<PartRow>();
  const parts = results.slice(0, STEP);
  if (!parts.length) return { done: true, page: document.pages, pages: document.pages };
  await requireCredits(ctx.userId, ctx.plan, 2);

  const groups = Array.from({ length: Math.ceil(parts.length / EMBED_BATCH) }, (_, i) =>
    parts.slice(i * EMBED_BATCH, (i + 1) * EMBED_BATCH),
  );
  const { model, value: made } = await withFallback(route, (m) =>
    Promise.all(
      groups.map((group) =>
        embed(
          m,
          group.map((part) => part.text),
          "document",
          ctx.signal,
        ),
      ),
    ),
  );
  await charge(
    ctx,
    model,
    made.reduce((n, group) => n + group.tokens, 0),
  );
  const save = db.prepare("UPDATE document_parts SET vector = ? WHERE asset_id = ? AND seq = ?");
  const vectors = made.flatMap((group) => group.vectors);
  await db.batch([
    db.prepare("UPDATE documents SET embed_model = ? WHERE asset_id = ?").bind(model.id, document.asset_id),
    ...parts.map((part, i) => save.bind(new Uint8Array(vectors[i].buffer), part.asset_id, part.seq)),
  ]);
  const last = parts[parts.length - 1].page;
  return { done: results.length <= STEP, page: last, pages: document.pages };
}

const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** Folds a plain plural, so "reactor" also finds "reactors". */
const stem = (word: string) => (word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word);

export interface Passage extends PartRow {
  score: number;
}

/** Parts looked at in one search. About four files of 1,000 pages. */
const MAX_PARTS = 4000;
const ROWS = 400;

/**
 * Finds passages by meaning and by exact words, and joins the two rankings.
 * Only parts that belong to `ctx.userId` are ever read.
 */
export async function searchDocuments(
  ctx: SearchContext,
  documents: DocumentRow[],
  query: string,
  limit = 8,
): Promise<Passage[]> {
  if (!documents.length) return [];
  const db = await getDb();
  const vectors = await queryVectors(ctx, documents, query);
  const terms = [...new Set(words(query).map(stem))].slice(0, 24);
  const modelOf = new Map(documents.map((d) => [d.asset_id, d.embed_model ?? ""]));

  const seen: { asset_id: string; seq: number; near: number; counts: number[]; length: number }[] = [];
  const holders = terms.map(() => 0);
  const marks = documents.map(() => "?").join(", ");
  for (let offset = 0; offset < MAX_PARTS; offset += ROWS) {
    const { results } = await db
      .prepare(
        `SELECT asset_id, seq, text, vector FROM document_parts
          WHERE asset_id IN (${marks}) AND user_id = ? ORDER BY asset_id, seq LIMIT ${ROWS} OFFSET ${offset}`,
      )
      .bind(...documents.map((d) => d.asset_id), ctx.userId)
      .all<{ asset_id: string; seq: number; text: string; vector: ArrayLike<number> | null }>();
    for (const row of results) {
      const wanted = vectors.get(modelOf.get(row.asset_id) ?? "");
      const found = words(row.text);
      const counts = terms.map(() => 0);
      for (const word of found) {
        const at = terms.indexOf(stem(word));
        if (at !== -1) counts[at]++;
      }
      counts.forEach((count, i) => {
        if (count) holders[i]++;
      });
      seen.push({
        asset_id: row.asset_id,
        seq: row.seq,
        near: wanted && row.vector ? similarity(wanted, Int8Array.from(new Uint8Array(row.vector))) : 0,
        counts,
        length: found.length,
      });
    }
    if (results.length < ROWS) break;
  }

  // BM25, over the parts of these files only.
  const average = seen.reduce((n, part) => n + part.length, 0) / (seen.length || 1) || 1;
  const exact = (part: (typeof seen)[number]) =>
    part.counts.reduce((sum, count, i) => {
      if (!count) return sum;
      const rarity = Math.log(1 + (seen.length - holders[i] + 0.5) / (holders[i] + 0.5));
      return sum + (rarity * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * part.length) / average));
    }, 0);
  const rank = (score: (part: (typeof seen)[number]) => number) =>
    seen
      .map((part, index) => ({ index, score: score(part) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 50);
  const joined = new Map<number, number>();
  for (const list of [rank((part) => part.near), rank(exact)]) {
    list.forEach(({ index }, place) => {
      joined.set(index, (joined.get(index) ?? 0) + 1 / (30 + place));
    });
  }
  const best = [...joined].sort((a, b) => b[1] - a[1]).slice(0, limit);
  return (
    await Promise.all(
      best.map(async ([index, score]) => {
        const row = await db
          .prepare(
            "SELECT asset_id, seq, page, label, text FROM document_parts WHERE asset_id = ? AND seq = ? AND user_id = ?",
          )
          .bind(seen[index].asset_id, seen[index].seq, ctx.userId)
          .first<PartRow>();
        return row ? { ...row, score } : null;
      }),
    )
  ).filter((passage) => passage !== null);
}

/** One vector of the question for each model the files were indexed with. Without one, exact words still work. */
async function queryVectors(ctx: SearchContext, documents: DocumentRow[], query: string) {
  const out = new Map<string, Int8Array>();
  for (const id of new Set(documents.map((d) => d.embed_model))) {
    const model = id && findModel(await getModels(), id);
    if (!model) continue;
    try {
      const { vectors, tokens } = await embed(model, [query], "query", ctx.signal);
      out.set(id, vectors[0]);
      await charge(ctx, model, tokens);
    } catch (error) {
      if (ctx.signal?.aborted) throw error;
      console.error("Embedding a question failed", error);
    }
  }
  return out;
}
