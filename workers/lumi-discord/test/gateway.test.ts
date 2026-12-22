// Lumi in normal chat (mentions and replies) and the Gateway connection, with fetch and the socket faked.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { forLumi, onMessage, requestText } from "../src/chat.ts";
import { INTENTS, LumiGateway } from "../src/gateway.ts";
import { tierFromRoles } from "../src/github.ts";

const ME = "900";
const ENV = {
  DISCORD_PUBLIC_KEY: "",
  GITHUB_ORG: "elixpo",
  STATUS_FEED: "https://status.test/feed.json",
  GSOC_SITE: "https://gsoc.test",
  POLLINATIONS_KEY: "pk",
  DISCORD_BOT_TOKEN: "bt",
  STAFF_ROLE_IDS: "222",
  ADMIN_ROLE_IDS: "111",
};

const message = (over: object = {}) => ({
  id: "m1", channel_id: "c1", guild_id: "g", content: `<@${ME}> who mentors crumb?`,
  author: { id: "42", username: "ada" }, member: { roles: [] }, mentions: [{ id: ME }], ...over,
});

interface Call { url: string; method: string; body: any }

/** channelType is what GET /channels/<id> answers; the model answers `model`. */
function mockNetwork(channelType: number, model: unknown = { reply: "Ayushman and Vivek, bamboo sprout.", actions: [] }) {
  const calls: Call[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.url.includes("pollinations")) return Response.json({ choices: [{ message: { content: JSON.stringify(model) } }] });
    if (call.url.includes("/messages?limit=")) {
      return Response.json([
        { id: "m1", content: "this one is skipped", author: { id: "42" } },
        { id: "m0", content: "Crumb is the Rust terminal.", author: { id: ME, bot: true } },
      ]);
    }
    if (call.url.startsWith("https://api.github.com")) {
      return Response.json({ number: 7, html_url: "https://github.com/elixpo/crumb.elixpo/issues/7" }, { status: 201 });
    }
    if (call.url.endsWith("/threads")) return Response.json({ id: "555" });
    if (call.url.endsWith("/typing")) return new Response(null, { status: 204 });
    if (call.method === "GET" && /\/channels\/\w+$/.test(call.url)) return Response.json({ id: "c1", type: channelType });
    return Response.json({ id: "x" });
  });
  return calls;
}

const posts = (calls: Call[]) => calls.filter((c) => c.method === "POST" && c.url.startsWith("https://discord.com") && !c.url.endsWith("/typing"));

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

describe("who the message is for", () => {
  test("a mention or a reply to Lumi, from a person in a server", () => {
    assert.equal(forLumi(message(), ME), true);
    assert.equal(forLumi(message({ mentions: [], referenced_message: { author: { id: ME } } }), ME), true);
  });
  test("everything else is ignored", () => {
    assert.equal(forLumi(message({ mentions: [] }), ME), false);
    assert.equal(forLumi(message({ author: { id: "7", bot: true } }), ME), false);
    assert.equal(forLumi(message({ guild_id: undefined }), ME), false);
    assert.equal(forLumi(message({ webhook_id: "w" }), ME), false);
  });
  test("the mention is taken out of the request", () => {
    assert.equal(requestText(message(), ME), "who mentors crumb?");
  });
  test("roles decide the tier", () => {
    assert.equal(tierFromRoles(["111"], ENV), "admin");
    assert.equal(tierFromRoles(["222"], ENV), "mentor");
    assert.equal(tierFromRoles(["333"], ENV), "member");
    assert.equal(tierFromRoles(undefined, ENV), "member");
  });
});

describe("onMessage", () => {
  test("a mention in a channel opens a thread on that message and answers there", async () => {
    const calls = mockNetwork(0);
    await onMessage(ENV as never, message(), ME);
    const [made, answer] = posts(calls);
    assert.equal(made.url, "https://discord.com/api/v10/channels/c1/messages/m1/threads");
    assert.equal(answer.url, "https://discord.com/api/v10/channels/555/messages");
    assert.equal(answer.body.content, "Ayushman and Vivek, bamboo sprout.");
    assert.equal(answer.body.message_reference, undefined);
    assert.ok(calls.some((c) => c.url.endsWith("/channels/555/typing")));
  });

  test("a reply in a thread follows the conversation and replies to the message", async () => {
    const calls = mockNetwork(11, { reply: "Vivek is the backup.", actions: [] });
    await onMessage(ENV as never, message({ content: "and the backup?", mentions: [], referenced_message: { author: { id: ME } } }), ME);
    const prompt = calls.find((c) => c.url.includes("pollinations"))!.body.messages[1].content;
    assert.match(prompt, /Lumi: Crumb is the Rust terminal\./);
    assert.doesNotMatch(prompt, /this one is skipped/);
    assert.match(prompt, /New request:\nand the backup\?/);
    const [answer] = posts(calls);
    assert.equal(answer.url, "https://discord.com/api/v10/channels/c1/messages");
    assert.deepEqual(answer.body.message_reference, { message_id: "m1", fail_if_not_exists: false });
    assert.ok(!calls.some((c) => c.url.endsWith("/threads")));
  });

  test("planned changes run at once, and what happened is in her reply", async () => {
    const calls = mockNetwork(11, { reply: "Opening it.", actions: [{ tool: "open_issue", repo: "crumb.elixpo", title: "Crash", body: "It crashes." }] });
    await onMessage({ ...ENV, GITHUB_WRITE_TOKEN: "gw" } as never, message(), ME);
    assert.ok(calls.some((c) => c.method === "POST" && c.url === "https://api.github.com/repos/elixpo/crumb.elixpo/issues"));
    const answers = posts(calls).filter((c) => c.url.endsWith("/channels/c1/messages"));
    assert.equal(answers.length, 1);
    assert.match(answers[0].body.content, /Opening it\.\n✅ \[Opened crumb\.elixpo#7: Crash\]/);
    assert.equal(answers[0].body.components, undefined);
  });

  test("a member's staff request is refused in the answer", async () => {
    const calls = mockNetwork(11, { reply: "Closing it.", actions: [{ tool: "close", repo: "crumb.elixpo", number: 3 }] });
    await onMessage(ENV as never, message(), ME);
    assert.equal(posts(calls).length, 1);
    assert.match(posts(calls)[0].body.content, /⛔ Only mentors and admins/);
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.github.com")));
  });

  test("messages not for Lumi cost nothing", async () => {
    const calls = mockNetwork(0);
    await onMessage(ENV as never, message({ mentions: [] }), ME);
    assert.equal(calls.length, 0);
  });
});

/** A fake socket and storage for the Gateway. */
function fakeGateway(stored: Record<string, unknown> = {}) {
  const store = new Map(Object.entries(stored));
  const alarms: number[] = [];
  const state = {
    storage: {
      get: async (k: string) => store.get(k),
      put: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => store.delete(k),
      setAlarm: async (when: number) => void alarms.push(when),
    },
  };
  const sent: any[] = [];
  const socket = { send: (s: string) => sent.push(JSON.parse(s)), accept() {}, addEventListener() {}, close() {} };
  mock.method(globalThis, "fetch", async () => Object.assign(new Response(null), { webSocket: socket }));
  const gw = new LumiGateway(state, ENV as never);
  return { gw, store, alarms, sent };
}

describe("LumiGateway", () => {
  test("HELLO logs in with the message intents and schedules a heartbeat", async () => {
    const { gw, alarms, sent } = fakeGateway();
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } }));
    assert.equal(sent[0].op, 2);
    assert.equal(sent[0].d.intents, INTENTS);
    assert.equal(INTENTS & (1 << 15), 1 << 15, "MESSAGE_CONTENT");
    assert.equal(alarms.length, 1);
  });

  test("READY remembers the session, and the next HELLO resumes it", async () => {
    const { gw, store, sent } = fakeGateway();
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 0, s: 1, t: "READY", d: { user: { id: ME }, session_id: "s1", resume_gateway_url: "wss://resume.test" } }));
    assert.equal(store.get("session"), "s1");
    assert.equal(gw.me, ME);
    await gw.frame(JSON.stringify({ op: 10, d: { heartbeat_interval: 40000 } }));
    assert.deepEqual(sent.at(-1), { op: 6, d: { token: "bt", session_id: "s1", seq: 1 } });
  });

  test("MESSAGE_CREATE goes to the chat handler", async () => {
    const { gw } = fakeGateway({ me: ME });
    const seen: unknown[] = [];
    gw.handle = async (_env, msg, me) => void seen.push([msg, me]);
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 0, s: 5, t: "MESSAGE_CREATE", d: { id: "m9" } }));
    assert.deepEqual(seen, [[{ id: "m9" }, ME]]);
    assert.equal(gw.seq, 5);
  });

  test("an invalid session that can't resume forgets it", async () => {
    const { gw, store } = fakeGateway({ session: "s1", resume: "wss://r", seq: 9 });
    await gw.ensure();
    await gw.frame(JSON.stringify({ op: 9, d: false }));
    assert.equal(store.has("session"), false);
    assert.equal(gw.ws, null);
  });

  test("a missed heartbeat ACK reconnects", async () => {
    const { gw, sent } = fakeGateway();
    await gw.ensure();
    await gw.alarm(); // sends a heartbeat, now waiting for the ACK
    assert.equal(sent.at(-1).op, 1);
    const first = gw.ws;
    await gw.alarm(); // no ACK came: drop and connect again
    assert.ok(gw.ws);
    assert.notEqual(gw.ws, null);
    assert.ok(first);
  });
});
