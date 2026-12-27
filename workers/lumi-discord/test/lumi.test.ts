// /ask as an agent: answers, planned actions, role checks, confirmation and the audit log.
// fetch is mocked; no keys are needed. Run with `npm test`.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { ASK_SYSTEM, agentSystem, parsePlan } from "../src/ai.ts";
import { CONTEXT } from "../src/context.ts";
import { MOD_LOG, actionsFrom, check, neutralise, tier, toolsFor } from "../src/github.ts";
import worker, { confirmMessage } from "../src/index.ts";
import { hideLinkPreviews, linkChannels, noDashes, shortLines } from "../src/ui.ts";

const hex = (bytes: ArrayBuffer | Uint8Array) => Buffer.from(bytes as ArrayBuffer).toString("hex");
const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
const PUBLIC_KEY = hex(await crypto.subtle.exportKey("raw", keys.publicKey));

const MENTOR_ROLE = "222";
const ENV = {
  DISCORD_PUBLIC_KEY: PUBLIC_KEY,
  GITHUB_ORG: "elixpo",
  STATUS_FEED: "https://status.test/feed.json",
  GSOC_SITE: "https://gsoc.test",
  POLLINATIONS_KEY: "pk",
  GITHUB_WRITE_TOKEN: "gw",
  STAFF_ROLE_IDS: `111,${MENTOR_ROLE}`,
};

const AUDITED = { ...ENV, DISCORD_BOT_TOKEN: "bot" }; // Lumi needs her token to write the audit line
const AUDIT_URL = `https://discord.com/api/v10/channels/${MOD_LOG}/messages`;
const member = (roles: string[] = [], permissions = "0") => ({ roles, permissions, user: { id: "42", username: "ada" } });
const MEMBER = member(["999"]);
const MENTOR = member([MENTOR_ROLE]);

interface Call { url: string; method: string; body: any }

async function send(interaction: object, env: object = ENV) {
  const body = JSON.stringify({ application_id: "app", token: "tok", ...interaction });
  const timestamp = "1700000000";
  const signature = hex(await crypto.subtle.sign("Ed25519", keys.privateKey, new TextEncoder().encode(timestamp + body)));
  const request = new Request("https://lumi.test/", {
    method: "POST", headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp }, body,
  });
  const pending: Promise<unknown>[] = [];
  const response = await worker.fetch(request, env as never, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
  const json = await response.json();
  await Promise.all(pending);
  return json as any;
}

/** The model answers `model`; GitHub answers like it made issue #7 and the description is "Old text". */
function mockNetwork(model: unknown = { reply: "Start with the contributor guide.", actions: [] }) {
  const calls: Call[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.url.includes("pollinations")) {
      return Response.json({ choices: [{ message: { content: typeof model === "string" ? model : JSON.stringify(model) } }] });
    }
    if (call.url.startsWith("https://api.github.com")) {
      if (call.url.endsWith("/labels?per_page=100")) return Response.json([{ name: "security" }, { name: "bug" }, { name: "good first issue" }]);
      if (call.url.includes("/users/ghost")) return Response.json({ message: "Not Found" }, { status: 404 });
      if (call.url.includes("/users/")) return Response.json({ login: call.url.split("/").pop() });
      if (call.url.endsWith("/assignees")) {
        // GitHub skips assignees it won't accept and still answers 201.
        const accepted = (call.body.assignees as string[]).filter((l) => l !== "outsider").map((login) => ({ login }));
        return Response.json({ number: 7, assignees: accepted }, { status: 201 });
      }
      return Response.json({ number: 7, html_url: "https://github.com/elixpo/crumb.elixpo/issues/7", body: "Old text" }, { status: call.method === "POST" ? 201 : 200 });
    }
    if (call.url.endsWith("/messages/@original")) return Response.json({ id: "m1", channel_id: "c1" });
    if (call.url.endsWith("/threads")) return Response.json({ id: "555" });
    if (call.url.includes("/messages?limit=")) {
      return Response.json([
        { content: "It still fails after the update", author: { id: "42", username: "ada" } },
        { content: "Try clearing the cache, little bamboo sprout.", author: { id: "app", bot: true } },
      ]);
    }
    if (call.method === "PUT" || call.method === "DELETE") return new Response(null, { status: 204 });
    if (call.url.startsWith("https://discord.com/api/v10/channels/")) return Response.json({ id: "x" });
    return new Response(null, { status: 204 });
  });
  return calls;
}

const patched = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/messages/@original") && c.method === "PATCH").at(-1)?.body;
const followUps = (calls: Call[]) => calls.filter((c) => c.url.endsWith("/webhooks/app/tok") && c.method === "POST").map((c) => c.body);
const github = (calls: Call[]) => calls.filter((c) => c.url.startsWith("https://api.github.com"));
const ask = (question: string, m: object = MEMBER, extra: object[] = []) => ({
  type: 2, member: m, data: { type: 1, name: "ask", options: [{ name: "question", type: 3, value: question }, ...extra] },
});
const press = (id: string, m: object, message: object) => ({ type: 3, member: m, data: { custom_id: id }, message });

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

describe("roles", () => {
  test("Administrator permission makes an admin", () => assert.equal(tier(member([], "8"), ENV), "admin"));
  test("a staff role makes a mentor", () => assert.equal(tier(MENTOR, ENV), "mentor"));
  test("anyone else is a member", () => assert.equal(tier(MEMBER, ENV), "member"));
  test("bad or missing data is a member", () => {
    assert.equal(tier(undefined, ENV), "member");
    assert.equal(tier({ permissions: "nope" }, ENV), "member");
    assert.equal(tier(MENTOR, { ...ENV, STAFF_ROLE_IDS: "" }), "member");
  });
  test("members may only open issues", () => {
    assert.deepEqual(toolsFor("member"), ["open_issue"]);
    assert.ok(toolsFor("mentor").includes("set_title"));
    assert.doesNotMatch(agentSystem("member"), /set_title/);
    assert.match(agentSystem("admin"), /set_title/);
  });
});

describe("check", () => {
  test("keeps a valid action and maps a project name to its repo", () => {
    assert.deepEqual(check({ tool: "set_title", repo: "crumb", number: "12", title: "New" }, "mentor"),
      { tool: "set_title", repo: "crumb.elixpo", number: 12, title: "New" });
  });
  test("refuses staff tools for members", () => {
    assert.match(String(check({ tool: "close", repo: "crumb.elixpo", number: 3 }, "member")), /mentors and admins/);
  });
  test("refuses unknown repos, tools and missing numbers", () => {
    assert.match(String(check({ tool: "open_issue", repo: "secret-repo", title: "t", body: "b" }, "admin")), /don't know/);
    assert.match(String(check({ tool: "merge", repo: "crumb.elixpo" }, "admin")), /can't do/);
    assert.match(String(check({ tool: "reopen", repo: "crumb.elixpo" }, "admin")), /number/);
    assert.match(String(check({ tool: "assign", repo: "crumb.elixpo", number: 1, login: "a b" }, "admin")), /username/);
  });
  test("labels may be a list or a comma string", () => {
    const a = check({ tool: "add_labels", repo: "crumb.elixpo", number: 1, labels: "bug, security" }, "admin");
    assert.deepEqual((a as { labels: string[] }).labels, ["bug", "security"]);
  });
});

describe("helpers", () => {
  test("neutralise stops GitHub pings", () => assert.equal(neutralise("thanks @octocat"), "thanks @\u200boctocat"));
  test("parsePlan reads JSON and treats plain text as an answer", () => {
    assert.deepEqual(parsePlan('```json\n{"reply":"Sure","actions":[{"tool":"reopen"}]}\n```'), { reply: "Sure", actions: [{ tool: "reopen" }] });
    assert.deepEqual(parsePlan("Just text"), { reply: "Just text", actions: [] });
  });
  test("a confirmation message round-trips its actions", () => {
    const a = check({ tool: "open_issue", repo: "crumb.elixpo", title: "Crash", body: "It crashes." }, "member");
    const msg = confirmMessage([a as never]);
    assert.equal(msg.flags, 64);
    assert.deepEqual(actionsFrom(msg), [{ tool: "open_issue", repo: "crumb.elixpo", title: "Crash", body: "It crashes." }]);
  });
  test("channel names become links, URL fragments and issue numbers don't", () => {
    assert.equal(linkChannels("Ask in #help or #find-an-issue."), "Ask in <#1582073220029354195> or <#1582132335657361438>.");
    assert.equal(linkChannels("See https://x.test/a#help and crumb#12 and #nope"), "See https://x.test/a#help and crumb#12 and #nope");
  });

  test("no em or en dashes reach Discord", () => {
    assert.equal(noDashes("Hey! I'm Lumi — Elixpo's panda."), "Hey! I'm Lumi, Elixpo's panda.");
    assert.equal(noDashes("Applications 15–30 Mar, mentors—two per idea"), "Applications 15-30 Mar, mentors, two per idea");
    assert.equal(noDashes("No dashes here - just a hyphen."), "No dashes here - just a hyphen.");
  });

  test("small talk gets a small answer", () => {
    assert.match(ASK_SYSTEM, /A greeting or small talk/);
assert.match(ASK_SYSTEM, /A greeting never mentions GSoC/);
assert.match(ASK_SYSTEM, /a line break between sentences/);
  });

  test("links are wrapped so Discord shows no preview", () => {
    assert.equal(hideLinkPreviews("See https://gsoc.elixpo.com/ideas/."), "See <https://gsoc.elixpo.com/ideas/>.");
    assert.equal(hideLinkPreviews("[guide](https://x.test/g) and <https://x.test/already>"), "[guide](<https://x.test/g>) and <https://x.test/already>");
  });

  test("the context never claims GSoC acceptance", () => {
    assert.match(CONTEXT, /applying to be a mentoring organisation/);
    assert.match(CONTEXT, /crumb\.elixpo/);
  });
});

describe("/ask", () => {
  test("a question gets a public answer and nothing else", async () => {
    const calls = mockNetwork();
    assert.deepEqual(await send(ask("How do I start?")), { type: 5 });
    const model = calls.find((c) => c.url.includes("pollinations"))!;
    assert.equal(model.body.model, "openai/gpt-5.4-nano");
    assert.deepEqual(model.body.response_format, { type: "json_object" });
    assert.match(model.body.messages[0].content, /ELIXPO CONTEXT/);
    assert.equal(patched(calls).content, "Start with the contributor guide.");
    assert.deepEqual(patched(calls).embeds, []);
    assert.equal(followUps(calls).length, 0);
    assert.equal(github(calls).length, 0);
  });

  test("private answers are ephemeral", async () => {
    mockNetwork();
    assert.deepEqual(await send(ask("hi", MEMBER, [{ name: "private", type: 5, value: true }])), { type: 5, data: { flags: 64 } });
  });

  test("a member asking for an issue gets it opened right away, logged, with the result in the answer", async () => {
    const calls = mockNetwork({
      reply: "Opening it in crumb.elixpo.",
      actions: [{ tool: "open_issue", repo: "crumb.elixpo", title: "Crash on save", body: "## What happens\nIt crashes. cc @octocat" }],
    });
    await send(ask("saving crashes crumb, open an issue"), AUDITED);
    const [created] = github(calls);
    assert.equal(created.url, "https://api.github.com/repos/elixpo/crumb.elixpo/issues");
    assert.match(created.body.body, /cc @\u200boctocat/);
    assert.match(patched(calls).content, /✅ \[Opened crumb\.elixpo#7: Crash on save\]/);
    assert.equal(followUps(calls).length, 0);
    assert.ok(calls.some((c) => c.url === AUDIT_URL));
  });

  test("a member asking to rename someone's PR is refused, and nothing changes", async () => {
    const calls = mockNetwork({ reply: "Renaming it.", actions: [{ tool: "set_title", repo: "crumb.elixpo", number: 4, title: "Mine now" }] });
    await send(ask("rename crumb.elixpo#4 to Mine now"));
    assert.match(patched(calls).content, /⛔ Only mentors and admins/);
    assert.equal(github(calls).length, 0);
  });

  test("assigning: the team by name, anyone else needs a GitHub username, and GitHub must accept it", async () => {
    const assign = (login: string) => ({ tool: "assign", repo: "agent.elixpo", number: 150, login });
    let calls = mockNetwork({ reply: "Assigning.", actions: [assign("<@1423320736424001736>")] });
    await send(ask("assign #150 to @Bhumika", MENTOR));
    assert.match(patched(calls).content, /❓ I need their GitHub username to assign agent\.elixpo#150\.\nWhat is it\?/);
    assert.equal(github(calls).length, 0);

    calls = mockNetwork({ reply: "Assigning.", actions: [assign("Souvik")] });
    await send(ask("assign #150 to souvik", MENTOR));
    assert.deepEqual(github(calls).at(-1)!.body, { assignees: ["dasouvik122005"] });
    assert.match(patched(calls).content, /✅ \[Assigned agent\.elixpo#150 to dasouvik122005\]/);

    calls = mockNetwork({ reply: "Assigning.", actions: [assign("ghost")] });
    await send(ask("assign #150 to ghost", MENTOR));
    assert.match(patched(calls).content, /❓ There's no GitHub user called ghost/);
    assert.ok(!github(calls).some((c) => c.url.endsWith("/assignees")));

    calls = mockNetwork({ reply: "Assigning.", actions: [assign("outsider")] });
    await send(ask("assign #150 to outsider", MENTOR));
    assert.match(patched(calls).content, /⚠️ GitHub didn't let me assign outsider/);
    assert.doesNotMatch(patched(calls).content, /✅/);
  });

  test("labels must already exist; names are matched without case", async () => {
    let calls = mockNetwork({ reply: "Labelling.", actions: [{ tool: "add_labels", repo: "crumb.elixpo", number: 3, labels: ["Bug"] }] });
    await send(ask("label crumb#3 bug", MENTOR));
    assert.deepEqual(github(calls).at(-1)!.body, { labels: ["bug"] });

    calls = mockNetwork({ reply: "Labelling.", actions: [{ tool: "add_labels", repo: "crumb.elixpo", number: 3, labels: ["bugg"] }] });
    await send(ask("label crumb#3 bugg", MENTOR));
    assert.match(patched(calls).content, /⚠️ crumb\.elixpo has no label "bugg"\.\nLabels there: security, bug, good first issue/);
    assert.ok(!github(calls).some((c) => c.method === "POST"));
  });

  test("says so when the text model isn't set up", async () => {
    const calls = mockNetwork();
    await send(ask("hi"), { ...ENV, POLLINATIONS_KEY: undefined });
    assert.match(patched(calls).embeds[0].description, /isn't set up yet/);
  });

  test("hides raw upstream model errors from Discord and logs them", async () => {
    const calls: Call[] = [];
    const logged: unknown[][] = [];
    mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      if (call.url.includes("pollinations")) return new Response("upstream failure", { status: 502 });
      return new Response(null, { status: 204 });
    });
    await send(ask("hi"));
    const desc = patched(calls).embeds[0].description;
    assert.match(desc, /I couldn't do that just now\./);
    assert.doesNotMatch(desc, /502|text model/);
    assert.equal(logged.length, 1);
  });

  test("slows down people who ask too fast", async () => {
    const calls = mockNetwork();
    const reply = await send(ask("hi"), { ...ENV, LIMITER: { limit: async () => ({ success: false }) } });
    assert.equal(reply.data.flags, 64);
    assert.equal(calls.length, 0);
  });
});

describe("threads", () => {
  const BOT = { ...ENV, DISCORD_BOT_TOKEN: "bt" };
  const inChannel = (q: string, m: object = MEMBER, channelType = 0) => ({ ...ask(q, m), guild_id: "g", channel: { id: "c1", type: channelType } });
  const channelPosts = (calls: Call[]) => calls.filter((c) => c.url.startsWith("https://discord.com/api/v10/channels/"));

  test("a public /ask opens a thread straight away and leaves nothing else in the channel", async () => {
    const calls = mockNetwork({ reply: "Bamboo first, then https://gsoc.elixpo.com/contributor-guide/", actions: [] });
    await send(inChannel("how do I start?"), BOT);
    const discord = calls.filter((c) => c.url.startsWith("https://discord.com")).map((c) => `${c.method} ${c.url.replace(/https:\/\/discord\.com\/api\/v10/, "")}`);
    assert.deepEqual(discord, [
      "GET /channels/c1/messages?limit=10", // the channel's recent messages, read as context
      "POST /channels/c1/threads",
      "PUT /channels/555/thread-members/42",
      "POST /channels/555/messages",
      "DELETE /webhooks/app/tok/messages/@original",
    ]);
    const [made, , answer] = channelPosts(calls).filter((c) => c.method !== "GET");
    assert.equal(made.body.type, 11);
    assert.match(made.body.name, /how do I start/);
    assert.equal(answer.body.content, "Bamboo first, then <https://gsoc.elixpo.com/contributor-guide/>");
    assert.equal(patched(calls), undefined);
  });

  test("/ask inside a thread reads the conversation first and answers in place", async () => {
    const calls = mockNetwork({ reply: "Then delete target/ too.", actions: [] });
    await send({ ...inChannel("still broken", MEMBER, 11), channel: { id: "777", type: 11 } }, BOT);
    const model = calls.find((c) => c.url.includes("pollinations"))!;
    const prompt = model.body.messages[1].content;
    assert.match(prompt, /ada: It still fails after the update/);
    assert.match(prompt, /Lumi: Try clearing the cache/);
    assert.match(prompt, /New request:\nstill broken/);
    assert.ok(calls.some((c) => c.url.endsWith("/channels/777/messages?limit=15")));
    assert.ok(!calls.some((c) => c.url.endsWith("/threads")));
    assert.equal(patched(calls).content, "Then delete target/ too.");
  });

  test("Ask Lumi on a message in a thread answers publicly, with the conversation", async () => {
    const calls = mockNetwork("Because the cache was stale.");
    const reply = await send({
      type: 2, member: MEMBER, guild_id: "g", channel: { id: "777", type: 11 },
      data: { type: 3, name: "Ask Lumi", target_id: "m1", resolved: { messages: { m1: { content: "why did that work?", author: { username: "ada" } } } } },
    }, BOT);
    assert.deepEqual(reply, { type: 5 });
    assert.match(calls.find((c) => c.url.includes("pollinations"))!.body.messages[1].content, /Earlier messages here, in this thread or channel/);
    assert.equal(patched(calls).content, "Because the cache was stale.");
  });

  test("planned changes run at once, and the result is in the answer in the thread", async () => {
    const calls = mockNetwork({ reply: "On it.", actions: [{ tool: "open_issue", repo: "crumb.elixpo", title: "Crash", body: "It crashes." }] });
    await send(inChannel("open an issue: saving crashes crumb"), BOT);
    const answer = channelPosts(calls).find((c) => c.url.endsWith("/channels/555/messages"))!;
    assert.match(answer.body.content, /On it\.\n✅ \[Opened crumb\.elixpo#7: Crash\]/);
    assert.equal(followUps(calls).length, 0);
  });

  test("privately, or without the bot token, Lumi answers in place", async () => {
    for (const [interaction, env] of [
      [{ ...inChannel("hi"), data: { type: 1, name: "ask", options: [{ name: "question", type: 3, value: "hi" }, { name: "private", type: 5, value: true }] } }, BOT],
      [inChannel("hi"), ENV],
    ] as [object, object][]) {
      const calls = mockNetwork();
      await send(interaction, env);
      assert.equal(channelPosts(calls).filter((c) => c.method !== "GET").length, 0); // reading context is fine; nothing is posted
      assert.equal(patched(calls).content, "Start with the contributor guide.");
    }
  });
});

describe("Confirm", () => {
  const plan = (...raws: object[]) => confirmMessage(raws.map((r) => check(r, "admin")) as never);

  test("opens the member's issue, neutralises mentions, announces and logs it", async () => {
    const calls = mockNetwork();
    const reply = await send(press("ask-ok", MEMBER, plan({ tool: "open_issue", repo: "crumb.elixpo", title: "Crash", body: "cc @octocat" })), AUDITED);
    assert.equal(reply.type, 7);
    assert.deepEqual(reply.data.components, []);
    const [created] = github(calls);
    assert.equal(created.url, "https://api.github.com/repos/elixpo/crumb.elixpo/issues");
    assert.match(created.body.body, /cc @\u200boctocat/);
    assert.match(created.body.body, /by \*\*ada\*\* through Lumi/);
    assert.match(patched(calls).embeds[0].title, /Done/);
    assert.match(followUps(calls)[0].content, /Opened crumb\.elixpo#7/);
    assert.ok(calls.some((c) => c.url === AUDIT_URL));
  });

  test("re-checks the role: a member can't run a staff action even from a confirmation", async () => {
    const calls = mockNetwork();
    await send(press("ask-ok", MEMBER, plan({ tool: "close", repo: "crumb.elixpo", number: 9 })));
    assert.equal(github(calls).length, 0);
    assert.match(patched(calls).embeds[0].description, /⛔ Only mentors and admins/);
  });

  test("a mentor's several changes run in order and each is logged", async () => {
    const calls = mockNetwork();
    await send(press("ask-ok", MENTOR, plan(
      { tool: "set_title", repo: "crumb.elixpo", number: 12, title: "Sandbox: deny network by default" },
      { tool: "add_labels", repo: "crumb.elixpo", number: 12, labels: ["security"] },
      { tool: "edit_description", repo: "crumb.elixpo", number: 12, body: "Tracked in #94." },
    )), AUDITED);
    const gh = github(calls).map((c) => `${c.method} ${c.url.replace("https://api.github.com/repos/elixpo/crumb.elixpo", "")}`);
    assert.deepEqual(gh, ["PATCH /issues/12", "GET /labels?per_page=100", "POST /issues/12/labels", "GET /issues/12", "PATCH /issues/12"]);
    assert.equal(github(calls)[4].body.body, "Old text\n\nTracked in #94.");
    assert.equal(calls.filter((c) => c.url === AUDIT_URL).length, 3);
  });

  test("Cancel changes nothing", async () => {
    const calls = mockNetwork();
    const reply = await send(press("ask-no", MENTOR, plan({ tool: "reopen", repo: "crumb.elixpo", number: 1 })));
    assert.equal(reply.type, 7);
    assert.equal(calls.length, 0);
  });
});

describe("Ask Lumi on a message", () => {
  test("explains the message privately", async () => {
    const calls = mockNetwork("That error means the build cache is stale.");
    const reply = await send({
      type: 2, member: MEMBER,
      data: { type: 3, name: "Ask Lumi", target_id: "m1", resolved: { messages: { m1: { content: "cargo: error E0463", author: { username: "bob" } } } } },
    });
    assert.deepEqual(reply, { type: 5, data: { flags: 64 } });
    assert.equal(patched(calls).content, "That error means the build cache is stale.");
  });
});

// Long paragraphs become one sentence per line; lists and code stay as they are.
assert.equal(shortLines("Wassup! I'm Lumi. What are you up to?"), "Wassup!\nI'm Lumi.\nWhat are you up to?");
assert.equal(shortLines("- one. Two\n- three"), "- one. Two\n- three");
assert.equal(shortLines("Run it.\n```\nx. Y\n```"), "Run it.\n```\nx. Y\n```");
assert.equal(shortLines("See https://gsoc.elixpo.com/ideas/ for v1.2 details."), "See https://gsoc.elixpo.com/ideas/ for v1.2 details.");
