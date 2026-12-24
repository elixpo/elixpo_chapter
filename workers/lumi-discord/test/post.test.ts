// Lumi posting in another channel for mentors and admins, and team tags. fetch is mocked; no keys needed.
import assert from "node:assert/strict";
import { afterEach, describe, mock, test } from "node:test";

import { agentSystem } from "../src/ai.ts";
import { answerCard } from "../src/discord.ts";
import { bareName, findChannel, postAction, runPlanned } from "../src/post.ts";
import { fixTeamTags } from "../src/team.ts";

const ENV = { DISCORD_PUBLIC_KEY: "k", GITHUB_ORG: "elixpo", STATUS_FEED: "", GSOC_SITE: "", DISCORD_BOT_TOKEN: "bot" };
const WHO = { id: "738661669332320287", name: "Ayushman" };
const VIVEK = "1083410267607683153";
const CHANNELS = [
  { id: "10", name: "🧑‍🏫│mentors", type: 0 },
  { id: "11", name: "📋│gsoc-admin", type: 0 },
  { id: "12", name: "💬│general", type: 0 },
  { id: "13", name: "Voice", type: 2 },
];

interface Call { url: string; method: string; body: any }

function mockDiscord() {
  const calls: Call[] = [];
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    if (call.url.endsWith("/guilds/g1/channels")) return Response.json(CHANNELS);
    if (call.method === "POST") return Response.json({ id: "m9" });
    return new Response(null, { status: 204 });
  });
  return calls;
}

afterEach(() => mock.restoreAll());

describe("channels", () => {
  test("names lose their emoji and separator", () => {
    assert.equal(bareName("🧑‍🏫│mentors"), "mentors");
    assert.equal(bareName("📋│gsoc-admin"), "gsoc-admin");
  });
  test("finds one text channel by name, with or without #", () => {
    assert.equal(findChannel(CHANNELS, "mentors")?.id, "10");
    assert.equal(findChannel(CHANNELS, "#🧑‍🏫│mentors")?.id, "10");
    assert.equal(findChannel(CHANNELS, "admin")?.id, "11");
    assert.equal(findChannel(CHANNELS, "voice"), undefined);
    assert.equal(findChannel(CHANNELS, "nowhere"), undefined);
  });
});

describe("team tags", () => {
  test("broken <@username> tags become real ones for the team, plain text for others", () => {
    assert.equal(fixTeamTags("hey <@vivekintech> and <@Souvik>"), `hey <@${VIVEK}> and <@1316764765628137509>`);
    assert.equal(fixTeamTags("hi <@stranger>"), "hi @stranger");
    assert.equal(fixTeamTags(`hi <@${VIVEK}>`), `hi <@${VIVEK}>`);
  });
  test("Lumi's own replies get the fix", () => {
    assert.match(answerCard("Thanks <@vivekintech>", []).content, new RegExp(`<@${VIVEK}>`));
  });
});

describe("post", () => {
  test("members can't post elsewhere and aren't told about it", async () => {
    const calls = mockDiscord();
    assert.match(await postAction(ENV, { channel: "mentors", text: "hi" }, "member", WHO, "g1"), /mentors and admins/);
    assert.equal(calls.length, 0);
    assert.doesNotMatch(agentSystem("member"), /post \{/);
    assert.match(agentSystem("admin"), /post \{/);
  });

  test("posts the exact text in the named channel, tags the team member and says who asked", async () => {
    const calls = mockDiscord();
    const line = await postAction(ENV, { channel: "mentors", text: "{{this}}", tag: ["Vivek"] }, "admin", WHO, "g1", { this: "Thanks for clearing the queue." });
    const sent = calls.find((c) => c.url.endsWith("/channels/10/messages"))!;
    assert.equal(sent.body.content, `<@${VIVEK}> Thanks for clearing the queue.\n-# From Ayushman, through Lumi`);
    assert.deepEqual(sent.body.allowed_mentions.parse, []);
    assert.ok(sent.body.allowed_mentions.users.includes(VIVEK));
    assert.match(line, /^✅ \[Posted in #mentors\]\(<https:\/\/discord\.com\/channels\/g1\/10\/m9>\)/);
    assert.ok(calls.some((c) => c.url.includes("/channels/1582129263572820031/messages")), "logged to #mod-log");
  });

  test("doesn't tag twice when the text already has the tag", async () => {
    const calls = mockDiscord();
    await postAction(ENV, { channel: "mentors", text: "<@vivekintech> please review", tag: ["Vivek"] }, "mentor", WHO, "g1");
    const sent = calls.find((c) => c.url.endsWith("/channels/10/messages"))!;
    assert.equal(sent.body.content, `<@${VIVEK}> please review\n-# From Ayushman, through Lumi`);
  });

  test("asks back when the channel or text is missing", async () => {
    mockDiscord();
    assert.match(await postAction(ENV, { channel: "nowhere", text: "hi" }, "admin", WHO, "g1"), /^❓ Which channel/);
    assert.match(await postAction(ENV, { channel: "mentors", text: " " }, "admin", WHO, "g1"), /^❓ What should I post/);
  });

  test("runPlanned sends posts to Discord, not to GitHub", async () => {
    const calls = mockDiscord();
    const lines = await runPlanned(ENV, [{ tool: "post", channel: "mentors", text: "hi" }], "admin", WHO, "g1");
    assert.equal(lines.length, 1);
    assert.match(lines[0], /Posted in #mentors/);
    assert.ok(!calls.some((c) => c.url.startsWith("https://api.github.com")));
  });
});

describe("relaying in Lumi's own voice", () => {
  test("the prompt asks her to retell the message, not to repost the asker's first person", () => {
    const s = agentSystem("admin");
    assert.match(s, /retold in your own voice as Lumi passing it on/);
    assert.match(s, /"I've added you as reviewer" becomes "Ayushman has added you as a reviewer"/);
    assert.match(s, /Only when they ask for their exact words/);
  });

  test("replace rewrites her earlier post instead of posting again", async () => {
    const calls = mockDiscord();
    const line = await postAction(ENV, {
      channel: "review-requests", text: "Hey Divyanshu! Ayushman has added you as a reviewer on 14 Crumb PRs.", tag: [],
      replace: "https://discord.com/channels/1582072918311960668/12/1585171278766022669",
    }, "admin", WHO, "1582072918311960668");
    const edit = calls.find((c) => c.method === "PATCH")!;
    assert.equal(edit.url, "https://discord.com/api/v10/channels/12/messages/1585171278766022669");
    assert.match(edit.body.content, /^Hey Divyanshu! Ayushman has added you/);
    assert.ok(!calls.some((c) => c.method === "POST" && c.url.endsWith("/channels/12/messages")), "no second post");
    assert.match(line, /^✅ \[Rewrote the post in <#12>\]/);
  });

  test("a link from another server is never edited; it posts normally", async () => {
    const calls = mockDiscord();
    await postAction(ENV, { channel: "general", text: "hi", replace: "https://discord.com/channels/999/12/5" }, "admin", WHO, "g1");
    assert.ok(!calls.some((c) => c.method === "PATCH"));
    assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith("/channels/12/messages")));
  });
});
