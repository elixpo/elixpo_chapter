#!/usr/bin/env node
/**
 * Refreshes the committed copy of the Pollinations catalogue.
 *
 *   npm run models:sync    fetch, write the snapshot and append to the log
 *   npm run models:check   exit 1 if the snapshot is out of date (writes nothing)
 */
import { readFile, writeFile } from "node:fs/promises";
import { diffCatalog, findModel, parseCatalog } from "../src/lib/models/catalog.ts";
import { MEDIA_ROUTES, PACKS } from "../src/lib/models/packs.ts";

const SNAPSHOT = new URL("../src/lib/models/snapshot.json", import.meta.url);
const LOG = new URL("../docs/MODEL_CHANGES.md", import.meta.url);
const check = process.argv.includes("--check");

const response = await fetch("https://gen.pollinations.ai/models", {
  signal: AbortSignal.timeout(30_000),
});
if (!response.ok) throw new Error(`Pollinations returned HTTP ${response.status}`);
// Health changes hourly, so the committed copy leaves it out.
const after = parseCatalog(await response.json()).map((m) => ({ ...m, health: "unknown" }));
if (after.length < 50) throw new Error(`Only ${after.length} models returned; refusing to sync`);

const before = JSON.parse(await readFile(SNAPSHOT, "utf8").catch(() => "[]"));
const changes = diffCatalog(before, after);

const routes = [...Object.values(PACKS).map((p) => [p.id, p.models]), ...Object.entries(MEDIA_ROUTES)];
const missing = routes.flatMap(([name, ids]) =>
  ids.filter((id) => !findModel(after, id)).map((id) => `${name}: ${id}`),
);

const count = (kind) => changes.filter((c) => c.change === kind).length;
console.log(
  `${after.length} models: ${count("added")} added, ${count("retired")} retired, ` +
    `${count("price")} repriced, ${count("capability")} changed`,
);
for (const line of missing) console.log(`Route no longer in the catalogue: ${line}`);

if (check) process.exit(changes.length ? 1 : 0);
if (!changes.length) process.exit(0);

await writeFile(SNAPSHOT, `[\n${after.map((m) => JSON.stringify(m)).join(",\n")}\n]\n`);

const heading = "# Model changes\n\nWritten by `npm run models:sync`. Newest first.\n";
const old = (await readFile(LOG, "utf8").catch(() => heading)).slice(heading.length);
const day = new Date().toISOString().slice(0, 10);
const lines = before.length
  ? changes.map((c) => `- ${c.change}: \`${c.modelId}\` (${c.detail})`)
  : [`- First snapshot: ${after.length} models`];
if (missing.length) lines.push(...missing.map((m) => `- **Route needs a new model:** ${m}`));
await writeFile(LOG, `${heading}\n## ${day}\n\n${lines.join("\n")}\n${old}`);
