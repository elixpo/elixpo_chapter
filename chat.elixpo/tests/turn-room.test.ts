// Runs the Durable Object in workerd, the runtime it has in production.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, expect, test } from "vitest";
import { unstable_splitSqlQuery } from "wrangler";
import { type AgentEvent, applyEvent, type Part, partsToText } from "@/lib/agent/events";
import { files } from "./d1";

const folder = mkdtempSync(join(tmpdir(), "turn-room-"));
let script = "";
let worker: Miniflare;
const launch = () =>
  new Miniflare({
    ...convertV4MiniflareOptions({
      modules: true,
      script,
      compatibilityDate: "2025-04-01",
      compatibilityFlags: ["nodejs_compat"],
      durableObjects: { TURNS: { className: "TurnRoom", useSQLite: true } },
      d1Databases: ["DB"],
      bindings: { CRON_SECRET: "cron" },
    }),
    resourcePersistencePath: folder,
  });

beforeAll(async () => {
  const out = await build({
    entryPoints: ["tests/worker/entry.ts"],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
  });
  script = out.outputFiles[0].text;
  worker = launch();
  const db = await worker.getD1Database("DB");
  for (const { sql } of files("migrations")) {
    for (const statement of unstable_splitSqlQuery(sql)) await db.prepare(statement).run();
  }
  await db.prepare("INSERT INTO users (id, email, created_at) VALUES ('u', 'u@example.com', 0)").run();
  for (const run of ["plain", "dies", "stopped", "long"]) {
    await db
      .prepare("INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (?, 'u', 't', 0, 0)")
      .bind(run)
      .run();
    await db
      .prepare(
        "INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (?1 || '-q', ?1, 'user', 'q', 0)",
      )
      .bind(run)
      .run();
    await db
      .prepare(
        `INSERT INTO runs (id, conversation_id, user_id, pack, model, status, started_at, request)
         VALUES (?1, ?1, 'u', 'quick', 'm', 'running', 0, json_object('answerId', ?1 || '-a', 'questionId', ?1 || '-q'))`,
      )
      .bind(run)
      .run();
  }
}, 60_000);
afterAll(async () => {
  await worker.dispose();
  rmSync(folder, { recursive: true, force: true });
});

const call = (path: string, method = "GET") => worker.dispatchFetch(`http://room/${path}`, { method });
const status = async (run: string) =>
  (await (await worker.getD1Database("DB")).prepare("SELECT status FROM runs WHERE id = ?").bind(run).first<any>())
    .status;

test("the object finishes a turn whose reader left, and rejoining misses nothing", async () => {
  expect((await call("plain/start?run=plain", "POST")).status).toBe(202);
  expect((await call("plain/start?run=plain", "POST")).status).toBe(409);
  const leaving = (await call("plain/events")).body!.getReader();
  await leaving.read();
  await leaving.cancel();
  const [whole, rest] = await Promise.all([
    call("plain/events").then((r) => r.text()),
    call("plain/events?from=10").then((r) => r.text()),
  ]);
  const lines = whole.trim().split("\n");
  expect(lines).toHaveLength(41);
  expect(rest.trim().split("\n")).toEqual(lines.slice(10));
  expect(await (await call("plain/events")).text()).toBe(whole);
  expect((await call("unknown/events")).status).toBe(404);
}, 20_000);

test("stop reaches the work", async () => {
  await call("stopped/start?run=stopped", "POST");
  expect((await call("stopped/stop", "POST")).status).toBe(204);
  expect(await (await call("stopped/events")).text()).toContain('"finish_reason":"cancelled"');
  expect(await status("stopped")).toBe("cancelled");
}, 20_000);

test("work that dies without an ending is closed as failed", async () => {
  await call("dies/start?run=dies", "POST");
  const text = await (await call("dies/events")).text();
  expect(text.trim().split("\n").at(-1)).toContain('"finish_reason":"failed"');
  expect(await status("dies")).toBe("failed");
}, 20_000);

test("after a restart the turn says it was interrupted and keeps its text", async () => {
  await call("long/start?run=long", "POST");
  await new Promise((resolve) => setTimeout(resolve, 3500));
  await worker.dispose();
  worker = launch();
  expect(await status("long")).toBe("running");
  const text = await (await call("long/events")).text();
  expect(text).toContain('"0 "');
  expect(text).toContain("interrupted");
  expect(await status("long")).toBe("failed");
  const db = await worker.getD1Database("DB");
  const kept = await db.prepare("SELECT content, status FROM messages WHERE id = 'long-a'").first<any>();
  expect(kept.status).toBe("failed");
  expect(kept.content).toMatch(/^0 1 2/);
}, 40_000);

const words = (text: string) =>
  partsToText(
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AgentEvent)
      .reduce<Part[]>(applyEvent, []),
  );
const THIRTY = Array.from({ length: 30 }, (_, n) => n).join(" ");

test("a code turn goes on through its rounds and through a restart", async () => {
  const db = await worker.getD1Database("DB");
  await db.prepare("CREATE TABLE rounds (id TEXT PRIMARY KEY, n INTEGER NOT NULL)").run();
  await db.prepare("INSERT INTO rounds VALUES ('calm', 0), ('cut', 0)").run();
  expect((await call("calm/start?code=1&run=calm", "POST")).status).toBe(202);
  // Asked again, it goes on as before.
  expect((await call("calm/start?code=1&run=calm", "POST")).status).toBe(202);
  expect(words(await (await call("calm/events?from=snapshot")).text())).toBe(THIRTY);

  await call("cut/start?code=1&run=cut", "POST");
  await new Promise((resolve) => setTimeout(resolve, 900));
  await worker.dispose();
  worker = launch();
  await call("cut/start?code=1&run=cut", "POST");
  expect(words(await (await call("cut/events?from=snapshot")).text())).toBe(THIRTY);
}, 60_000);
