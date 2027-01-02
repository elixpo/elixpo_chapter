import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { CLOSE, MAX_BOTS, MAX_FRAME, ROUTE_TTL_MS } from "../src/relay.ts";
import { world } from "./helpers.ts";

// Owner "owner" runs bot 900 in server 100. Discord user 200 is linked to the Crumb account "ana";
// Discord user 300 isn't linked. Account "owner2" runs bot 901 in the same server.
const BOT = "900";
const GUILD = "100";
const links = { "200": "ana" };
const SECRET = "SECRET-MESSAGE-TEXT";

const botHello = (extra: Record<string, unknown> = {}) => ({ role: "bot", bot_user_id: BOT, guild_ids: [GUILD], device: "pi", ...extra });

let n = 0;
const route = (extra: Record<string, unknown> = {}) => ({
  type: "route",
  request_id: `req-${String(++n).padStart(6, "0")}`,
  bot_user_id: BOT,
  kind: "mention",
  discord_user_id: "200",
  guild_id: GUILD,
  guild_name: "Crumb fans",
  channel_id: "110",
  channel_name: "general",
  message_id: "120",
  content: `summarise ${SECRET}`,
  context: [{ id: "119", author_id: "300", content: `earlier ${SECRET}` }],
  ...extra,
});

/** A world with the owner's bot and Ana's laptop connected. */
async function setup(data: Record<string, unknown> = {}) {
  const w = world({ links, ...data });
  const bot = await w.connect("owner", botHello());
  const ana = await w.connect("ana", { role: "user", device: "laptop" });
  return { w, bot, ana };
}

/** Routes a mention from Ana and returns its request id. */
async function routed(w: ReturnType<typeof world>, bot: Awaited<ReturnType<typeof w.connect>>) {
  const r = route();
  await w.say("owner", bot, r);
  assert.equal(bot.last().status, "delivered");
  return r.request_id;
}

const originalLog = console.log;
afterEach(() => {
  console.log = originalLog;
});

describe("hello", () => {
  test("a user hello gets hello_ok with the link state", async () => {
    const w = world({ links });
    const ana = await w.connect("ana", { device: "laptop\n(zsh)" }); // role defaults to user
    assert.deepEqual(ana.sent[0], { type: "hello_ok", protocol: 2, role: "user", account: "ana", discord_linked: true });
    assert.equal(ana.deserializeAttachment()!.device, "laptop(zsh)");
    const bob = await w.connect("bob", { role: "user" });
    assert.equal(bob.sent[0].discord_linked, false);
  });

  test("a bot hello registers the bot id and servers, and binds the bot to the account", async () => {
    const w = world();
    const bot = await w.connect("owner", botHello({ guild_ids: [GUILD, "101"] }));
    assert.deepEqual(bot.sent[0], { type: "hello_ok", protocol: 2, role: "bot", account: "owner", bot_user_id: BOT, guilds: 2 });
    assert.equal(w.db.data.bots![BOT], "owner");
    assert.deepEqual(w.state("owner").store.get(`guilds:${BOT}`), [GUILD, "101"]);
    // reconnecting later with the same account is fine
    const again = await w.connect("owner", botHello());
    assert.equal(again.sent[0].type, "hello_ok");
  });

  test("a bot hello needs a bot id and a list of server ids", async () => {
    for (const bad of [{ bot_user_id: "x" }, { bot_user_id: undefined }, { guild_ids: "100" }, { guild_ids: ["abc"] }, { guild_ids: Array(101).fill(GUILD) }]) {
      const w = world();
      const bot = await w.connect("owner", botHello(bad));
      assert.equal(bot.sent[0].code, "bad_hello", JSON.stringify(bad));
      assert.equal(bot.closed[0].code, CLOSE.protocol);
    }
  });

  test("another account can't register a bot id that is already bound", async () => {
    const w = world({ bots: { [BOT]: "owner" } });
    const thief = await w.connect("mallory", botHello());
    assert.equal(thief.sent[0].code, "bot_taken");
    assert.equal(thief.closed[0].code, CLOSE.botTaken);
    assert.equal(w.db.data.bots![BOT], "owner");
    // and it never became a bot connection
    assert.equal(w.relay("mallory").sockets("bot").length, 0);
  });

  test("when D1 is down a bot hello is refused (try again later), not bound", async () => {
    const w = world({ fail: true });
    const bot = await w.connect("owner", botHello());
    assert.equal(bot.sent[0].code, "unavailable");
    assert.equal(bot.closed[0].code, CLOSE.unavailable);
  });

  test("an account can connect at most MAX_BOTS distinct bots; the same bot again replaces the old connection", async () => {
    const w = world();
    const first = await w.connect("owner", botHello());
    const second = await w.connect("owner", botHello({ bot_user_id: "901" }));
    assert.equal(second.sent[0].type, "hello_ok");
    const third = await w.connect("owner", botHello({ bot_user_id: "902" }));
    assert.equal(MAX_BOTS, 2);
    assert.equal(third.sent[0].code, "too_many_bots");
    assert.equal(third.closed[0].code, CLOSE.tooManyBots);

    const replacement = await w.connect("owner", botHello());
    assert.equal(replacement.sent[0].type, "hello_ok");
    assert.equal(first.closed[0].code, CLOSE.replaced);
  });

  test("a connection can't switch roles or bots", async () => {
    const w = world();
    const bot = await w.connect("owner", botHello());
    await w.say("owner", bot, { type: "hello", protocol: 2, role: "user" });
    assert.equal(bot.last().code, "bad_hello");
    const bot2 = await w.connect("owner", botHello());
    await w.say("owner", bot2, { type: "hello", protocol: 2, ...botHello({ bot_user_id: "901" }) });
    assert.equal(bot2.last().code, "bad_hello");
  });
});

describe("route outcomes", () => {
  test("linked and online: the user's devices get the event with request_id and via_bot", async () => {
    const { w, bot, ana } = await setup();
    const phone = await w.connect("ana", { role: "user" });
    const r = route();
    await w.say("owner", bot, r);

    assert.deepEqual(bot.last(), { type: "route_result", request_id: r.request_id, status: "delivered", devices: 2 });
    for (const device of [ana, phone]) {
      assert.deepEqual(device.last(), {
        type: "event",
        request_id: r.request_id,
        kind: "mention",
        discord_user_id: "200",
        guild_id: GUILD,
        channel_id: "110",
        message_id: "120",
        content: r.content,
        context: r.context,
        via_bot: { bot_user_id: BOT, guild_name: "Crumb fans", channel_name: "general" },
      });
    }
    assert.ok(w.state("owner").store.has(`out:${r.request_id}`));
    assert.ok(w.state("ana").store.has(`in:${r.request_id}`));
    // the bot is never told whose account it reached
    assert.ok(!JSON.stringify(bot.sent).includes("\"ana\""));
  });

  test("linked but offline: route_result offline, nothing remembered", async () => {
    const w = world({ links });
    const bot = await w.connect("owner", botHello());
    const r = route();
    await w.say("owner", bot, r);
    assert.deepEqual(bot.last(), { type: "route_result", request_id: r.request_id, status: "offline" });
    assert.equal([...w.state("owner").store.keys()].filter((k) => k.startsWith("out:")).length, 0);
  });

  test("a bot connection of the linked account doesn't count as the user being online", async () => {
    const w = world({ links: { "200": "owner" } });
    const bot = await w.connect("owner", botHello());
    await w.say("owner", bot, route());
    assert.equal(bot.last().status, "offline");
  });

  test("not linked: route_result unlinked with the link page", async () => {
    const { w, bot, ana } = await setup();
    const r = route({ discord_user_id: "300" });
    await w.say("owner", bot, r);
    assert.deepEqual(bot.last(), { type: "route_result", request_id: r.request_id, status: "unlinked", link_url: "https://crumb.test/connect/discord" });
    assert.equal(ana.of("event").length, 0);
  });

  test("the owner's own Discord account routes to the owner's own Crumb (same relay)", async () => {
    const w = world({ links: { "200": "owner" } });
    const bot = await w.connect("owner", botHello());
    const laptop = await w.connect("owner", { role: "user" });
    const r = route();
    await w.say("owner", bot, r);
    assert.equal(bot.last().status, "delivered");
    assert.equal(laptop.last().type, "event");
    assert.equal(bot.of("event").length, 0);
  });

  test("dm and slash routes; names are optional", async () => {
    const { w, bot, ana } = await setup();
    await w.say("owner", bot, route({ kind: "dm", guild_id: undefined, guild_name: undefined, channel_name: undefined }));
    assert.equal(bot.last().status, "delivered");
    assert.deepEqual(ana.last().via_bot, { bot_user_id: BOT });
    assert.equal("guild_id" in ana.last(), false);
    await w.say("owner", bot, route({ kind: "slash" }));
    assert.equal(bot.last().status, "delivered");
  });

  test("malformed routes are refused with bad_route", async () => {
    const { w, bot, ana } = await setup();
    const bad = [
      { request_id: "short" },
      { bot_user_id: "901" }, // not the bot this connection registered
      { kind: "reaction" },
      { discord_user_id: "ana" },
      { discord_user_id: BOT },
      { guild_id: "555" }, // not a registered server
      { guild_id: undefined }, // a mention needs a server
      { kind: "dm" }, // a dm has no server
      { content: 42 },
      { content: "x".repeat(4001) },
      { context: "nope" },
      { context: Array(51).fill({}) },
    ];
    for (const extra of bad) {
      await w.say("owner", bot, route(extra));
      assert.equal(bot.last().code, "bad_route", JSON.stringify(extra).slice(0, 80));
    }
    assert.equal(ana.of("event").length, 0);
  });

  test("a user connection can't route", async () => {
    const { w, ana } = await setup();
    await w.say("ana", ana, route());
    assert.equal(ana.last().code, "wrong_role");
  });

  test("a repeated request id is a duplicate", async () => {
    const { w, bot } = await setup();
    const r = route();
    await w.say("owner", bot, r);
    await w.say("owner", bot, r);
    assert.equal(bot.last().status, "duplicate");
  });

  test("the rate limit applies per linked account", async () => {
    const { w, bot, ana } = await setup();
    const keys: string[] = [];
    w.env.LIMITER = { limit: async ({ key }: { key: string }) => (keys.push(key), { success: false }) } as unknown as RateLimit;
    await w.say("owner", bot, route());
    assert.equal(bot.last().status, "rate_limited");
    assert.deepEqual(keys, ["route:ana"]);
    assert.equal(ana.of("event").length, 0);
  });
});

describe("draft, post and post_result", () => {
  test("go only to the bot that routed the request, and the result comes back to the user", async () => {
    const { w, bot, ana } = await setup();
    const other = await w.connect("owner2", botHello({ bot_user_id: "901" }));
    const id = await routed(w, bot);

    await w.say("ana", ana, { type: "draft", request_id: id, text: `draft ${SECRET}` });
    assert.deepEqual(bot.last(), { type: "draft", request_id: id }); // no text: unapproved drafts stay with the user

    await w.say("ana", ana, { type: "post", request_id: id, text: "Here is the summary." });
    assert.deepEqual(bot.last(), { type: "post", request_id: id, text: "Here is the summary." });

    // another bot can't answer for it
    await w.say("owner2", other, { type: "post_result", request_id: id, ok: true, message_id: "130" });
    assert.equal(other.last().code, "unknown_request");
    assert.equal(ana.of("post_result").length, 0);
    assert.equal(other.of("draft").length + other.of("post").length, 0);

    await w.say("owner", bot, { type: "post_result", request_id: id, ok: true, message_id: "130", extra: "ignored" });
    assert.deepEqual(ana.last(), { type: "post_result", request_id: id, ok: true, message_id: "130" });
    assert.ok(!w.state("owner").store.has(`out:${id}`));
    assert.ok(!w.state("ana").store.has(`in:${id}`));

    // once posted, the request is closed
    await w.say("ana", ana, { type: "post", request_id: id, text: "again" });
    assert.equal(ana.last().code, "unknown_request");
  });

  test("a failed post keeps the request open so the user can retry", async () => {
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    await w.say("ana", ana, { type: "post", request_id: id, text: "hi" });
    await w.say("owner", bot, { type: "post_result", request_id: id, ok: false, error: "x".repeat(500) });
    assert.equal(ana.last().ok, false);
    assert.equal(ana.last().error.length, 200);
    await w.say("ana", ana, { type: "post", request_id: id, text: "hi again" });
    assert.equal(bot.last().text, "hi again");
  });

  test("another account's Crumb can't answer a request routed to Ana", async () => {
    const { w, bot } = await setup();
    const id = await routed(w, bot);
    const eve = await w.connect("eve", { role: "user" });
    await w.say("eve", eve, { type: "post", request_id: id, text: "hijack" });
    assert.equal(eve.last().code, "unknown_request");
    assert.equal(bot.of("post").length, 0);
  });

  test("when the routing bot has gone, the user is told; a reconnect of the same bot gets it", async () => {
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    bot.close(1000, "bye");
    await w.say("ana", ana, { type: "post", request_id: id, text: "hi" });
    assert.equal(ana.last().code, "bot_offline");
    const back = await w.connect("owner", botHello());
    await w.say("ana", ana, { type: "post", request_id: id, text: "hi" });
    assert.deepEqual(back.last(), { type: "post", request_id: id, text: "hi" });
  });

  test("post text must be 1-2000 characters", async () => {
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    for (const text of ["", "   ", "x".repeat(2001), 5]) {
      await w.say("ana", ana, { type: "post", request_id: id, text });
      assert.equal(ana.last().code, "bad_message");
    }
    assert.equal(bot.of("post").length, 0);
  });

  test("a bot connection can't send user messages", async () => {
    const { w, bot } = await setup();
    const id = await routed(w, bot);
    await w.say("owner", bot, { type: "post", request_id: id, text: "hi" });
    assert.equal(bot.last().code, "wrong_role");
  });
});

describe("cancel", () => {
  test("goes to the routing bot and closes the request on both sides", async () => {
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    await w.say("ana", ana, { type: "cancel", request_id: id });
    assert.deepEqual(bot.last(), { type: "cancel", request_id: id });
    assert.ok(!w.state("owner").store.has(`out:${id}`));
    assert.ok(!w.state("ana").store.has(`in:${id}`));
    await w.say("owner", bot, { type: "post_result", request_id: id, ok: true });
    assert.equal(bot.last().code, "unknown_request");
  });
});

describe("request_buttons and button", () => {
  test("the user's Crumb asks the bot for buttons; the bot reports the press back", async () => {
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    await w.say("ana", ana, { type: "request_buttons", request_id: id, text: "Proposed reply" });
    assert.deepEqual(bot.last(), { type: "request_buttons", request_id: id, text: "Proposed reply" });

    await w.say("owner", bot, { type: "button", request_id: id, action: "edit", text: "Edited reply" });
    assert.deepEqual(ana.last(), { type: "button", request_id: id, action: "edit", text: "Edited reply" });
    await w.say("owner", bot, { type: "button", request_id: id, action: "approve" });
    assert.deepEqual(ana.last(), { type: "button", request_id: id, action: "approve" });

    await w.say("owner", bot, { type: "button", request_id: id, action: "delete-everything" });
    assert.equal(bot.last().code, "bad_message");
    // the request is still open after a button press: the user's Crumb decides what happens next
    await w.say("ana", ana, { type: "post", request_id: id, text: "Edited reply" });
    assert.equal(bot.last().type, "post");
  });
});

describe("request expiry", () => {
  test(`requests are forgotten after ${ROUTE_TTL_MS / 3_600_000} hours`, async () => {
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    assert.ok(w.state("owner").alarmAt());

    w.advance(ROUTE_TTL_MS - 1000);
    await w.say("ana", ana, { type: "draft", request_id: id, text: "still open" });
    assert.equal(bot.last().type, "draft");

    w.advance(2000);
    await w.say("ana", ana, { type: "post", request_id: id, text: "too late" });
    assert.equal(ana.last().code, "unknown_request");
    await w.say("owner", bot, { type: "button", request_id: id, action: "approve" });
    assert.equal(bot.last().code, "unknown_request");
    assert.equal(bot.of("post").length, 0);
  });

  test("the alarm prunes expired requests and re-arms for the rest", async () => {
    const { w, bot } = await setup();
    const first = await routed(w, bot);
    w.advance(60_000);
    const second = await routed(w, bot);
    w.advance(ROUTE_TTL_MS - 30_000);
    await w.relay("owner").alarm();
    const store = w.state("owner").store;
    assert.ok(!store.has(`out:${first}`));
    assert.ok(store.has(`out:${second}`));
    assert.equal(w.state("owner").alarmAt(), (store.get(`out:${second}`) as { exp: number }).exp);
  });
});

describe("limits and logging", () => {
  test(`frames over ${MAX_FRAME / 1024} KiB close the socket with 1009; a big but legal route passes`, async () => {
    const { w, bot, ana } = await setup();
    const context = Array.from({ length: 50 }, (_, i) => ({ id: String(i), content: "y".repeat(1000) }));
    await w.say("owner", bot, route({ content: "x".repeat(4000), context }));
    assert.equal(bot.last().status, "delivered");

    const huge = JSON.stringify(route({ context: [{ content: "z".repeat(MAX_FRAME) }] }));
    await w.say("owner", bot, huge);
    assert.equal(bot.closed[0].code, CLOSE.tooBig);

    // multi-byte characters count as bytes
    await w.say("ana", ana, JSON.stringify({ type: "ping", pad: "é".repeat(MAX_FRAME / 2) }));
    assert.equal(ana.closed[0].code, CLOSE.tooBig);
  });

  test("message content, context and drafts are never logged", async () => {
    const lines: string[] = [];
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    const { w, bot, ana } = await setup();
    const id = await routed(w, bot);
    await w.say("ana", ana, { type: "draft", request_id: id, text: `draft ${SECRET}` });
    await w.say("ana", ana, { type: "request_buttons", request_id: id, text: `buttons ${SECRET}` });
    await w.say("owner", bot, { type: "button", request_id: id, action: "edit", text: `edit ${SECRET}` });
    await w.say("ana", ana, { type: "post", request_id: id, text: `post ${SECRET}` });
    await w.say("owner", bot, { type: "post_result", request_id: id, ok: true, message_id: "130" });
    await w.say("owner", bot, route({ discord_user_id: "300" }));
    console.log = originalLog;

    assert.ok(lines.length >= 5, "the flow logs ids");
    for (const line of lines) {
      assert.ok(!line.includes(SECRET), line);
      assert.ok(!line.includes("Crumb fans") && !line.includes("general"), line);
    }
    assert.ok(lines.some((l) => l.includes(id)));
  });
});
