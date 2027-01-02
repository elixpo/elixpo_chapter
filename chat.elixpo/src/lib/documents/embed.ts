import { pollinations } from "@/lib/agent/pollinations";
import type { CatalogModel } from "@/lib/models/catalog";

export const EMBED_BATCH = 32;
const DIMENSIONS = 512;

/** Turns up to 32 texts into vectors of one signed byte per dimension, which is enough to rank them. */
export async function embed(
  model: CatalogModel,
  input: string[],
  role: "query" | "document",
  signal?: AbortSignal,
): Promise<{ vectors: Int8Array[]; tokens: number }> {
  const response = await pollinations("/v1/embeddings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: model.id,
      input,
      dimensions: DIMENSIONS,
      // Only Cohere tells questions and documents apart. Others may refuse the word.
      ...(model.id.startsWith("cohere/") ? { input_type: role } : {}),
    }),
    signal,
  });
  const raw = (await response.json()) as {
    data?: { index?: number; embedding: number[] }[];
    usage?: { prompt_tokens?: number };
  };
  const vectors: Int8Array[] = [];
  raw.data?.forEach((item, i) => {
    vectors[item.index ?? i] = compact(item.embedding);
  });
  if (vectors.length !== input.length || vectors.includes(undefined as never)) {
    throw new Error("The embedding model returned fewer vectors than texts");
  }
  return { vectors, tokens: raw.usage?.prompt_tokens || Math.ceil(input.join("").length / 4) };
}

/** Cosine similarity ignores length, so each vector is scaled to use the whole range of a byte. */
export function compact(values: number[]): Int8Array {
  const top = values.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
  return Int8Array.from(values, (value) => Math.round((value / top) * 127));
}

export function similarity(a: Int8Array, b: Int8Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}
