import { getDb, getEnv } from "@/lib/server/env";
import { type CatalogModel, diffCatalog, findModel, type ModelChange, parseCatalog } from "./catalog";
import { MEDIA_ROUTES, type MediaTask, PACKS, PAID_MEDIA_ROUTES, type PackId, resolveRoute } from "./packs";
import snapshot from "./snapshot.json";

const SNAPSHOT = snapshot as unknown as CatalogModel[];
const MEMORY_TTL_MS = 5 * 60 * 1000;
let cached: { models: CatalogModel[]; at: number } | null = null;

/** Live catalogue from D1, or the committed snapshot before the first refresh. */
export async function getModels(): Promise<CatalogModel[]> {
  if (cached && Date.now() - cached.at < MEMORY_TTL_MS) return cached.models;
  try {
    const { results } = await (await getDb())
      .prepare("SELECT data FROM models WHERE retired_at IS NULL")
      .all<{ data: string }>();
    const models = results.map((row) => JSON.parse(row.data) as CatalogModel);
    cached = { models: models.length ? models : SNAPSHOT, at: Date.now() };
    return cached.models;
  } catch (error) {
    console.error("Model registry unavailable, using the snapshot", error);
    return SNAPSHOT;
  }
}

/** The pack's route, led by the model the person picked, if it is available. */
export async function modelsForPack(pack: PackId, preferred?: string): Promise<CatalogModel[]> {
  const models = await getModels();
  const route = resolveRoute(models, PACKS[pack].models);
  const [chosen] = preferred ? resolveRoute(models, [preferred]) : [];
  return chosen ? [chosen, ...route.filter((m) => m.id !== chosen.id)] : route;
}

export async function modelsForTask(task: MediaTask, preferred?: string, paid = false): Promise<CatalogModel[]> {
  const models = await getModels();
  const route = resolveRoute(models, [...((paid && PAID_MEDIA_ROUTES[task]) || []), ...MEDIA_ROUTES[task]]);
  const chosen = preferred ? findModel(models, preferred) : undefined;
  return chosen ? [chosen, ...route.filter((m) => m.id !== chosen.id)] : route;
}

/** Fetches the catalogue, stores it, and records what changed since last time. */
export async function refreshModels(): Promise<{ total: number; changes: ModelChange[] }> {
  const env = await getEnv();
  const base = env.POLLINATIONS_BASE_URL || "https://gen.pollinations.ai";
  const response = await fetch(`${base}/models`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`Model catalogue: HTTP ${response.status}`);
  const live = parseCatalog(await response.json());
  // A near-empty reply is an outage, not 200 models retiring at once.
  if (live.length < 50) throw new Error(`Model catalogue returned only ${live.length} models`);

  const { results } = await env.DB.prepare("SELECT id, data, retired_at FROM models").all<{
    id: string;
    data: string;
    retired_at: number | null;
  }>();
  const active = results.filter((r) => !r.retired_at).map((r) => JSON.parse(r.data) as CatalogModel);
  const retired = new Set(results.filter((r) => r.retired_at).map((r) => r.id));
  const changes = (results.length ? diffCatalog(active, live) : []).map((c) =>
    c.change === "added" && retired.has(c.modelId) ? { ...c, change: "restored" as const } : c,
  );

  const now = Date.now();
  const upsert = env.DB.prepare(
    `INSERT INTO models (id, category, title, publisher, data, health, first_seen, last_seen)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
     ON CONFLICT (id) DO UPDATE SET category = ?2, title = ?3, publisher = ?4, data = ?5,
       health = ?6, last_seen = ?7, retired_at = NULL`,
  );
  const log = env.DB.prepare("INSERT INTO model_changes (model_id, change, detail, seen_at) VALUES (?, ?, ?, ?)");
  const statements = [
    ...live.map((m) => upsert.bind(m.id, m.category, m.title, m.publisher, JSON.stringify(m), m.health, now)),
    env.DB.prepare("UPDATE models SET retired_at = ? WHERE last_seen < ? AND retired_at IS NULL").bind(now, now),
    ...changes.map((c) => log.bind(c.modelId, c.change, c.detail, now)),
  ];
  for (let i = 0; i < statements.length; i += 100) await env.DB.batch(statements.slice(i, i + 100));
  cached = null;
  return { total: live.length, changes };
}

export async function recentChanges(limit = 40) {
  const { results } = await (await getDb())
    .prepare("SELECT model_id, change, detail, seen_at FROM model_changes ORDER BY id DESC LIMIT ?")
    .bind(limit)
    .all<{ model_id: string; change: string; detail: string; seen_at: number }>();
  return results;
}
