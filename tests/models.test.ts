import { expect, test } from "vitest";
import { creditsFor } from "@/lib/billing/plans";
import { type CatalogModel, diffCatalog, findModel, parseCatalog } from "@/lib/models/catalog";
import { CHAT_MODELS, MEDIA_ROUTES, PACKS, PAID_MEDIA_ROUTES, resolveRoute } from "@/lib/models/packs";
import snapshot from "@/lib/models/snapshot.json";

const models = snapshot as unknown as CatalogModel[];
const model = (change: Partial<CatalogModel> = {}): CatalogModel => ({
  ...models[0],
  id: "a/b",
  aliases: [],
  ...change,
});

test("every route in use is in the catalogue", () => {
  const ids = [
    ...Object.values(PACKS).flatMap((p) => p.models),
    ...Object.values(MEDIA_ROUTES).flat(),
    ...Object.values(PAID_MEDIA_ROUTES).flat(),
    ...CHAT_MODELS.map((m) => m.id),
  ];
  expect(ids.filter((id) => !findModel(models, id))).toEqual([]);
});

test("every pack model can call tools", () => {
  for (const id of [...Object.values(PACKS).flatMap((p) => p.models), ...CHAT_MODELS.map((m) => m.id)])
    expect(findModel(models, id)?.tools, id).toBe(true);
});

test("a route skips models that are down and prefers healthy ones", () => {
  const list = [
    model({ id: "x/1", health: "down" }),
    model({ id: "x/2", health: "degraded" }),
    model({ id: "x/3", health: "unknown" }),
  ];
  expect(resolveRoute(list, ["x/1", "x/2", "x/3", "x/missing"]).map((m) => m.id)).toEqual(["x/3", "x/2"]);
});

test("the change log records additions, removals and prices, not health", () => {
  const before = [model({ id: "x/1" }), model({ id: "x/2", pricing: { promptTextTokens: 1 } }), model({ id: "x/3" })];
  const after = [
    model({ id: "x/1", health: "down" }),
    model({ id: "x/2", pricing: { promptTextTokens: 2 } }),
    model({ id: "x/4" }),
  ];
  expect(diffCatalog(before, after).map((c) => `${c.modelId} ${c.change}`)).toEqual([
    "x/2 price",
    "x/4 added",
    "x/3 retired",
  ]);
});

test("a catalogue in an unknown shape gives no models instead of failing", () => {
  expect(parseCatalog(null)).toEqual([]);
  expect(parseCatalog({ data: "x" })).toEqual([]);
});

test("credits round up and are never free", () => {
  const priced = model({ pricing: { promptTextTokens: 0.000001, completionTextTokens: 0.000002 } });
  expect(creditsFor(priced, { inputTokens: 1, outputTokens: 1 })).toBe(1);
  expect(creditsFor(priced, { inputTokens: 1000, outputTokens: 500 })).toBe(2);
  expect(creditsFor(priced, { inputTokens: 1000, outputTokens: 501 })).toBe(3);
});
