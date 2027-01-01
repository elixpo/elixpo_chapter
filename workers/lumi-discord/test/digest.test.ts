// The morning PR digest: subscriptions, the message, and /digest. fetch is mocked; the Durable Object runs in memory.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { DIGEST_CRON, LumiDigest, digestAction, digestMessage, plate, runDigests } from "../src/digest.ts";
import worker from "../src/index.ts";

const VIVEK = { id: "1083410267607683153", name: "Vivek" };
const STRANGER = { id: "999", name: "newbie" };

function memoryStore() {
  const map = new Map<string, unknown>();
  const storage = {
    get: async (k: string) => map.get(k),
    put: async (k: string, v: unknown) => void map.set(k, v),
    delete: async (k: string) => map.delete(k),
    list: async ({ prefix }: { prefix: string }) => new Map([...map].filter(([k]) => k.startsWith(prefix))),
  };
  const obj = new LumiDigest({ storage }, {} as any);
  return { map, DIGEST: { idFromName: () => "x", get: () => ({ fetch: (u: string, init?: RequestInit) => obj.fetch(new Request(u, init)) }) } };
}

const pr = (n: number, title: string, extra: object = {}) => ({
  number: n, title, html_url: `https://github.com/elixpo/sketch.elixpo/pull/${n}`, updated_at: "2026-12-21T10:00:00Z",
  repository_url: "https://api.github.com/repos/elixpo/sketch.elixpo", pull_request: {}, user: { login: "dasouvik122005" }, ...extra,
});

interface Call { url: string; method: string; body: any }
function network(found: Record<string, object[]> = {}) {
  const calls: Call[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const u = decodeURIComponent(String(url));
    calls.push({ url: u, method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (u.includes("api.github.com/search")) {
      const key = Object.keys(found).find((k) => u.includes(k));
      const items = key ? found[key] : [];
      return new Response(JSON.stringify({ total_count: items.length, items }));
    }
    if (u.endsWith("/threads")) return new Response(JSON.stringify({ id: "555" }));
    return new Response(JSON.stringify({ id: "1" }));
  });
  return calls;
}

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

describe("digestMessage", () => {
  const sub = { user: VIVEK.id, name: "Vivek", github: "ez-vivek", thread: "555" };
  test("quiet when nothing is waiting, unless asked", () => {
    const empty = { review: [], assigned: [], mine: [] };
    assert.equal(digestMessage(sub, empty), null);
    assert.match(digestMessage(sub, empty, true)!.content, /Nothing waiting/);
  });
  test("sections, links and pings only the subscriber", () => {
    const m = digestMessage(sub, { review: [pr(306, "Fix export")], assigned: [], mine: [pr(12, "Mine")] })!;
    assert.match(m.content, /Waiting for your review \(1\)/);
    assert.match(m.content, /\[sketch\.elixpo#306\]\(<https:\/\/github\.com\/elixpo\/sketch\.elixpo\/pull\/306>\) Fix export · by dasouvik122005/);
    assert.match(m.content, /Your open PRs \(1\)/);
    assert.doesNotMatch(m.content, /Assigned to you/);
    assert.deepEqual(m.allowed_mentions, { parse: [], users: [VIVEK.id] });
    assert.ok(m.content.length <= 2000);
  });
});

test("plate shows a self-assigned PR once", async () => {
  const mine = pr(12, "Mine");
  network({ "assignee:": [mine, pr(7, "Other")], "author:": [mine] });
  const p = (await plate({} as any, "ez-vivek"))!;
  assert.deepEqual(p.assigned.map((it) => it.number), [7]);
  assert.deepEqual(p.mine.map((it) => it.number), [12]);
});

describe("digest via @Lumi", () => {
  test("on: the team needs no username; a private thread is opened and the first digest posted", async () => {
    const { map, DIGEST } = memoryStore();
    const calls = network({ "review-requested:ez-vivek": [pr(306, "Fix export")] });
    const env = { DISCORD_BOT_TOKEN: "t", DIGEST } as any;
    const said = await digestAction(env, "on", VIVEK, { id: "42", type: 0 });
    assert.match(said, /Subscribed.*ez-vivek.*<#555>/);
    const made = calls.find((c) => c.url.endsWith("/channels/42/threads"))!;
    assert.equal(made.body.type, 12);
    assert.ok(calls.some((c) => c.method === "PUT" && c.url.endsWith(`/channels/555/thread-members/${VIVEK.id}`)));
    assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/channels/555/messages")));
    assert.deepEqual(map.get(`sub:${VIVEK.id}`), { user: VIVEK.id, name: "Vivek", github: "ez-vivek", thread: "555" });
  });

  test("on inside a thread uses it; strangers give a username", async () => {
    const { map, DIGEST } = memoryStore();
    const calls = network();
    const env = { DISCORD_BOT_TOKEN: "t", DIGEST } as any;
    assert.match(await digestAction(env, "on", STRANGER, { id: "77", type: 11 }), /Tell me your GitHub username/);
    assert.match(await digestAction(env, "on", STRANGER, { id: "77", type: 11 }, "bad name!"), /isn't a GitHub username/);
    assert.match(await digestAction(env, "on", STRANGER, { id: "77", type: 11 }, "@octocat"), /octocat.*<#77>/);
    assert.ok(!calls.some((c) => c.url.endsWith("/threads")));
    assert.equal((map.get("sub:999") as any).thread, "77");
  });

  test("now and off", async () => {
    const { map, DIGEST } = memoryStore();
    network();
    const env = { DISCORD_BOT_TOKEN: "t", DIGEST } as any;
    assert.match(await digestAction(env, "now", VIVEK, { id: "42", type: 0 }), /aren't subscribed/);
    await digestAction(env, "on", VIVEK, { id: "42", type: 0 });
    assert.match(await digestAction(env, "now", VIVEK, { id: "42", type: 0 }), /Posted in <#555>/);
    assert.match(await digestAction(env, "off", VIVEK, { id: "42", type: 0 }), /no more/);
    assert.equal(map.size, 0);
    assert.match(await digestAction(env, "off", VIVEK, { id: "42", type: 0 }), /weren't subscribed/);
  });

  test("not set up", async () => {
    assert.match(await digestAction({} as any, "on", VIVEK, { id: "1", type: 0 }), /isn't set up/);
  });
});

describe("the daily run", () => {
  test("posts only to people with something waiting", async () => {
    const { DIGEST } = memoryStore();
    network();
    const env = { DISCORD_BOT_TOKEN: "t", GITHUB_TOKEN: "g", DIGEST } as any;
    await digestAction(env, "on", VIVEK, { id: "42", type: 0 });
    await digestAction(env, "on", STRANGER, { id: "77", type: 11 }, "octocat");
    mock.restoreAll();
    mock.method(globalThis, "setTimeout", (fn: () => void) => { fn(); return 0; });
    const calls = network({ "review-requested:octocat": [pr(1, "Look")] });
    await runDigests(env);
    const posts = calls.filter((c) => c.method === "POST" && c.url.includes("/messages"));
    assert.deepEqual(posts.map((c) => c.url.split("/channels/")[1]), ["77/messages"]);
  });

  test("the digest cron runs digests, not the gateway check", async () => {
    let gateway = 0;
    const waits: Promise<unknown>[] = [];
    const { DIGEST } = memoryStore();
    const env = { DISCORD_BOT_TOKEN: "t", DIGEST, GATEWAY: { idFromName: () => "x", get: () => ({ fetch: async () => { gateway += 1; return new Response(""); } }) } } as any;
    const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p) } as any;
    await worker.scheduled({ cron: DIGEST_CRON }, env, ctx);
    await Promise.all(waits);
    assert.equal(gateway, 0);
    await worker.scheduled({ cron: "* * * * *" }, env, ctx);
    await Promise.all(waits);
    assert.equal(gateway, 1);
  });
});
