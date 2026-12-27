/**
 * The Pollinations catalogue in the shape this app uses. Pure functions with no
 * imports, so the worker, the tests and scripts/sync-models.mjs all share them.
 */

export type ModelCategory = "text" | "image" | "video" | "audio" | "realtime" | "embedding" | "3d";

export type Health = "healthy" | "degraded" | "down" | "unknown";

export interface CatalogModel {
  id: string;
  aliases: string[];
  category: ModelCategory;
  title: string;
  publisher: string;
  description: string;
  input: string[];
  output: string[];
  tools: boolean;
  reasoning: boolean;
  webSearch: boolean;
  contextLength: number | null;
  paidOnly: boolean;
  voices: string[];
  /** Pollen per unit, keyed as Pollinations names it. */
  pricing: Record<string, number>;
  health: Health;
  addedAt: number;
}

const CATEGORIES = new Set<string>(["text", "image", "video", "audio", "realtime", "embedding", "3d"]);

type Raw = Record<string, any>;

function health(raw: Raw): Health {
  const status = raw.health?.status;
  if (status === "healthy" || status === "degraded") return status;
  return !status || status === "unknown" ? "unknown" : "down";
}

/** Community-hosted models are skipped: their operators and uptime vary. */
export function parseCatalog(payload: unknown): CatalogModel[] {
  const list: Raw[] = Array.isArray(payload) ? payload : ((payload as Raw)?.data ?? []);
  const models: CatalogModel[] = [];
  for (const raw of list) {
    const id = raw.name ?? raw.id;
    if (typeof id !== "string" || raw.community || !CATEGORIES.has(raw.category)) continue;
    const pricing: Record<string, number> = {};
    for (const [key, value] of Object.entries(raw.pricing ?? {})) {
      const amount = Number(value);
      if (key !== "currency" && Number.isFinite(amount)) pricing[key] = amount;
    }
    models.push({
      id,
      aliases: raw.aliases ?? [],
      category: raw.category,
      title: raw.title ?? id,
      publisher: raw.publisher ?? id.split("/")[0],
      description: raw.description ?? "",
      input: raw.input_modalities ?? [],
      output: raw.output_modalities ?? [],
      tools: Boolean(raw.tools),
      reasoning: Boolean(raw.reasoning),
      webSearch: (raw.capabilities ?? []).includes("web_search"),
      contextLength: raw.context_length ?? null,
      paidOnly: Boolean(raw.paid_only),
      voices: raw.voices ?? [],
      pricing,
      health: health(raw),
      addedAt: raw.added_date ?? 0,
    });
  }
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

export type ChangeKind = "added" | "retired" | "restored" | "price" | "capability";

export interface ModelChange {
  modelId: string;
  change: ChangeKind;
  detail: string;
}

const capabilities = (m: CatalogModel) =>
  JSON.stringify([m.input, m.output, m.tools, m.reasoning, m.webSearch, m.contextLength, m.paidOnly]);

function priceDetail(before: CatalogModel, after: CatalogModel): string {
  const keys = new Set([...Object.keys(before.pricing), ...Object.keys(after.pricing)]);
  return [...keys]
    .filter((key) => before.pricing[key] !== after.pricing[key])
    .map((key) => `${key} ${before.pricing[key] ?? "none"} to ${after.pricing[key] ?? "none"}`)
    .join("; ");
}

/** Health is left out on purpose: it moves hourly and would bury real changes. */
export function diffCatalog(before: CatalogModel[], after: CatalogModel[]): ModelChange[] {
  const old = new Map(before.map((m) => [m.id, m]));
  const now = new Set(after.map((m) => m.id));
  const changes: ModelChange[] = [];
  for (const model of after) {
    const previous = old.get(model.id);
    if (!previous) {
      changes.push({ modelId: model.id, change: "added", detail: model.title });
      continue;
    }
    const price = priceDetail(previous, model);
    if (price) changes.push({ modelId: model.id, change: "price", detail: price });
    if (capabilities(previous) !== capabilities(model)) {
      changes.push({
        modelId: model.id,
        change: "capability",
        detail: "modalities, tools, context or access changed",
      });
    }
  }
  for (const model of before) {
    if (!now.has(model.id)) {
      changes.push({ modelId: model.id, change: "retired", detail: model.title });
    }
  }
  return changes;
}

export function findModel(models: CatalogModel[], id: string): CatalogModel | undefined {
  return models.find((m) => m.id === id) ?? models.find((m) => m.aliases.includes(id));
}
