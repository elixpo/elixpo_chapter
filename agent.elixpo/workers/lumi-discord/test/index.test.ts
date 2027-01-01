// Run with `npm test` (Node 22.18+ runs this TypeScript directly; no build step, no dependencies).
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { commands } from "../src/commands.ts";
import worker, { buttons, card, statusReply, verify } from "../src/index.ts";

const hex = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as ArrayBuffer).toString("hex");

const ENV = {
  DISCORD_PUBLIC_KEY: "",
  GITHUB_ORG: "elixpo",
  STATUS_FEED: "https://status.test/feed.json",
  GSOC_SITE: "https://gsoc.test",
};

// A throwaway Ed25519 key pair, so no Discord account or real key is needed.
const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", keys.publicKey));

async function signed(body: string, timestamp = "1700000000") {
  const signature = hex(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body)));
  return new Request("https://lumi.test/", {
    method: "POST",
    headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
    body,
  });
}

describe("verify", () => {
  const body = JSON.stringify({ type: 1 });

  test("accepts a request signed with the matching key", async () => {
    assert.equal(await verify(await signed(body), body, PUBLIC_KEY), true);
  });

  test("rejects a wrong signature", async () => {
    const other = await signed("something else");
    const request = new Request("https://lumi.test/", {
      method: "POST",
      headers: {
        "x-signature-ed25519": other.headers.get("x-signature-ed25519")!,
        "x-signature-timestamp": "1700000000",
      },
    });
    assert.equal(await verify(request, body, PUBLIC_KEY), false);
  });

  test("rejects a missing signature or timestamp header", async () => {
    for (const header of ["x-signature-ed25519", "x-signature-timestamp"]) {
      const request = await signed(body);
      request.headers.delete(header);
      assert.equal(await verify(request, body, PUBLIC_KEY), false, header);
    }
  });

  test("rejects a tampered body", async () => {
    assert.equal(await verify(await signed(body), JSON.stringify({ type: 2 }), PUBLIC_KEY), false);
  });

  test("rejects an empty public key", async () => {
    assert.equal(await verify(await signed(body), body, ""), false);
  });
});

describe("card", () => {
  test("cuts title, description and fields to Discord's limits", () => {
    const embed = card({
      title: "t".repeat(300),
      description: "d".repeat(5000),
      fields: Array.from({ length: 30 }, (_, i) => ({ name: `f${i}`, value: "v" })),
    });
    assert.equal(embed.title.length, 256);
    assert.equal(embed.description.length, 4096);
    assert.equal(embed.fields.length, 25);
    assert.equal(embed.fields[24].name, "f24");
  });

  test("leaves short values alone", () => {
    const embed = card({ title: "Hello", description: "World" });
    assert.equal(embed.title, "Hello");
    assert.equal(embed.description, "World");
    assert.deepEqual(embed.fields, []);
  });
});

describe("buttons", () => {
  test("splits 7 links into rows of 5 and 2", () => {
    const links = Array.from({ length: 7 }, (_, i): [string, string] => [`L${i}`, `https://x.test/${i}`]);
    const rows = buttons(...links);
    assert.deepEqual(rows.map((row) => row.components.length), [5, 2]);
    assert.equal(rows[1].components[1].label, "L6");
    assert.ok(rows.every((row) => row.type === 1));
  });

  test("includes the emoji only when given", () => {
    const [row] = buttons(["With", "https://x.test/a", "🔗"], ["Without", "https://x.test/b"]);
    assert.deepEqual(row.components[0].emoji, { name: "🔗" });
    assert.equal("emoji" in row.components[1], false);
  });
});

describe("statusReply with fetch mocked", () => {
  beforeEach(() => mock.restoreAll());
  afterEach(() => mock.restoreAll());

  test("summarises the status feed", async () => {
    mock.method(globalThis, "fetch", async () =>
      Response.json({
        products: [
          { label: "Crumb", health: "operational", uptime24hPct: 100 },
          { label: "Mails", health: "outage", uptime24hPct: 42.5 },
        ],
      }),
    );
    const reply = await statusReply(ENV);
    const [embed] = reply.embeds;
    assert.match(embed.description, /1 service is down/);
    assert.equal(embed.footer.text, "2 services monitored");
    assert.deepEqual(embed.fields.map((f: { name: string }) => f.name), ["🔴 Down (1)", "🟢 Operational (1)"]);
  });

  test("throws when the feed answers 500", async () => {
    mock.method(globalThis, "fetch", async () => new Response("boom", { status: 500 }));
    await assert.rejects(statusReply(ENV), /status\.test answered 500/);
  });

  test("/status turns an upstream 500 into an error card on the follow-up", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return String(url).startsWith(ENV.STATUS_FEED) ? new Response("boom", { status: 500 }) : new Response(null, { status: 204 });
    });
    const pending: Promise<unknown>[] = [];
    const body = JSON.stringify({ type: 2, application_id: "app", token: "tok", data: { name: "status" } });

    const response = await worker.fetch(await signed(body), { ...ENV, DISCORD_PUBLIC_KEY: PUBLIC_KEY }, {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    } as never);
    assert.deepEqual(await response.json(), { type: 5 });
    await Promise.all(pending);

    const followUp = calls.find((c) => c.url.includes("/webhooks/app/tok/messages/@original"));
    assert.ok(followUp, "the deferred reply is patched");
    assert.equal(followUp.init?.method, "PATCH");
    const [embed] = JSON.parse(String(followUp.init?.body)).embeds;
    assert.equal(embed.title, "Something went wrong");
    assert.doesNotMatch(embed.description, /answered 500/);
    assert.doesNotMatch(embed.description, /status\.test/);
    assert.match(embed.description, /I couldn't do that just now\./);
  });
});

test("every registered slash command appears in /help and reaches a handler", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json([]));
  async function invoke(name: string) {
    const pending: Promise<unknown>[] = [];
    const body = JSON.stringify({ type: 2, application_id: "app", token: "tok", data: { type: 1, name } });
    const response = await worker.fetch(await signed(body), { ...ENV, DISCORD_PUBLIC_KEY: PUBLIC_KEY }, {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    } as never);
    await Promise.all(pending);
    assert.equal(response.status, 200);
    return response.json();
  }

  const help = JSON.stringify((await invoke("help")).data.embeds);
  for (const { name, type } of commands) {
    if ((type ?? 1) !== 1) continue;
    assert.match(help, new RegExp("/" + name + "\\b"), name);
    const result = await invoke(name);
    assert.ok([4, 5].includes(result.type), name);
    assert.doesNotMatch(result.data?.content ?? "", /I don't know that command yet/, name);
  }
});
