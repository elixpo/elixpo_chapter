// The instant PR welcome: same text and marker as the Python sweep, signed webhooks only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import worker from "../src/index.ts";
import { validSignature, welcomeBody } from "../src/welcome.ts";

const SECRET = "s3cret";
const ENV = { DISCORD_PUBLIC_KEY: "", GITHUB_ORG: "elixpo", STATUS_FEED: "", GSOC_SITE: "", GITHUB_WEBHOOK_SECRET: SECRET, GITHUB_WRITE_TOKEN: "gw" };

async function sign(body: string, secret = SECRET) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function deliver(payload: object, event = "pull_request", secret = SECRET) {
  const body = JSON.stringify(payload);
  const request = new Request("https://lumi.test/github", {
    method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": await sign(body, secret) },
  });
  return worker.fetch(request, ENV as never, { waitUntil() {} } as never);
}

const opened = (over: object = {}) => ({
  action: "opened",
  repository: { name: "crumb.elixpo", private: false, owner: { login: "elixpo" } },
  pull_request: { number: 42, user: { login: "octocat" } },
  ...over,
});

function github(existing: object[] = []) {
  const calls: { url: string; method: string; body: any }[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if ((init?.method || "GET") === "GET") return Response.json(existing);
    return Response.json({ id: 1 }, { status: 201 });
  });
  return calls;
}

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

test("the text is word for word the Python sweep's (shared fixture)", () => {
  assert.equal(welcomeBody("crumb.elixpo", "octocat", 42), readFileSync(new URL("./fixtures/pr-welcome.md", import.meta.url), "utf8"));
});

test("signatures", async () => {
  assert.equal(await validSignature(SECRET, "x", await sign("x")), true);
  assert.equal(await validSignature(SECRET, "x", await sign("y")), false);
  assert.equal(await validSignature(SECRET, "x", null), false);
  assert.equal(await validSignature("", "x", "sha256=00"), false); // no secret set: nothing is trusted
});

describe("POST /github", () => {
  test("a new pull request is welcomed at once, as the sweep would", async () => {
    const calls = github();
    const res = await deliver(opened());
    assert.equal(res.status, 200);
    const post = calls.find((c) => c.method === "POST")!;
    assert.equal(post.url, "https://api.github.com/repos/elixpo/crumb.elixpo/issues/42/comments");
    assert.equal(post.body.body, welcomeBody("crumb.elixpo", "octocat", 42));
  });

  test("never twice, never for elixpo itself, private repos or other events", async () => {
    let calls = github([{ body: welcomeBody("crumb.elixpo", "octocat", 42) }]);
    assert.equal(await (await deliver(opened())).text(), "already welcomed");
    assert.ok(!calls.some((c) => c.method === "POST"));
    for (const payload of [
      opened({ pull_request: { number: 1, user: { login: "elixpoo" } } }),
      opened({ repository: { name: "x", private: true, owner: { login: "elixpo" } } }),
      opened({ action: "synchronize" }),
      opened({ repository: { name: "x", private: false, owner: { login: "someone-else" } } }),
    ]) {
      calls = github();
      assert.equal(await (await deliver(payload)).text(), "ignored");
      assert.equal(calls.length, 0);
    }
    assert.equal(await (await deliver({ zen: "hi" }, "ping")).text(), "pong");
  });

  test("a wrong signature is refused and does nothing", async () => {
    const calls = github();
    const res = await deliver(opened(), "pull_request", "not-the-secret");
    assert.equal(res.status, 401);
    assert.equal(calls.length, 0);
  });
});
