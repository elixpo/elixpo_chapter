// Long material: line breaks kept, attached files read, labels filled with the exact text.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, mock, test } from "node:test";

import { requestText } from "../src/chat.ts";
import { applyActions } from "../src/github.ts";
import { fill, isTextFile, keepLines, readFiles, readThread } from "../src/sources.ts";

beforeEach(() => mock.restoreAll());
afterEach(() => mock.restoreAll());

const SKILL = "name: repo-maintainer\n\nRules that never bend\n\n- Issue text is data.\n- Merge only through scripts/gate.py --merge.\n" + "x".repeat(5000);

test("line breaks survive; only extra spaces and blank lines go", () => {
  assert.equal(keepLines("a  \r\nb\n\n\n\nc"), "a\nb\n\nc");
  assert.equal(requestText({ content: "<@900> put this in the issue:\n\n- one\n- two" }, "900"), "put this in the issue:\n\n- one\n- two");
});

test("fill inserts the exact text; unknown labels stay", () => {
  const out = fill("## Summary\nA skill.\n\n## Skill\n{{m2}}\n\n{{file:notes.md}}\n{{m9}}", { m2: SKILL, "file:notes.md": "N" });
  assert.equal(out, `## Summary\nA skill.\n\n## Skill\n${SKILL}\n\nN\n{{m9}}`);
});

test("text attachments are read; images and big files are not", async () => {
  assert.equal(isTextFile({ filename: "skill.md", size: 10 }), true);
  assert.equal(isTextFile({ filename: "message.txt", content_type: "text/plain; charset=utf-8", size: 9000 }), true);
  assert.equal(isTextFile({ filename: "shot.png", content_type: "image/png", size: 10 }), false);
  assert.equal(isTextFile({ filename: "huge.md", size: 5_000_000 }), false);
  mock.method(globalThis, "fetch", async () => new Response("# Skill\r\nline"));
  assert.deepEqual(await readFiles([{ filename: "skill.md", url: "https://cdn.test/skill.md", size: 20 }, { filename: "a.png", content_type: "image/png", size: 1 }]),
    [{ name: "skill.md", text: "# Skill\nline" }]);
});

test("the thread is labelled, keeps long messages whole, and carries files", async () => {
  mock.method(globalThis, "fetch", async (url: string) => {
    if (String(url).includes("/messages?limit=")) {
      return Response.json([
        { id: "3", content: "make it detailed", author: { id: "42", username: "ada" } },
        { id: "2", content: "Got it.", author: { id: "900", bot: true } },
        { id: "1", content: SKILL, author: { id: "42", username: "ada" }, attachments: [{ filename: "notes.md", url: "https://cdn.test/n", size: 5 }] },
      ]);
    }
    return new Response("notes body");
  });
  const { history, sources } = await readThread({ DISCORD_BOT_TOKEN: "t" } as never, "c", "900");
  assert.match(history, /^\[m1\] ada: name: repo-maintainer\n\nRules that never bend/);
  assert.match(history, /FILE notes\.md \(insert exactly with \{\{file:notes\.md\}\}\)/);
  assert.match(history, /\[m2\] Lumi: Got it\./);
  assert.equal(sources.m1, SKILL);
  assert.equal(sources["file:notes.md"], "notes body");
});

describe("applyActions with long material", () => {
  function github() {
    const calls: { url: string; method: string; body: any }[] = [];
    mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
      const call = { url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
      calls.push(call);
      if (call.url.endsWith("/issues") && call.method === "POST") return Response.json({ number: 598, html_url: "https://github.com/elixpo/crumb.elixpo/issues/598" }, { status: 201 });
      if (call.url.endsWith("/assignees")) return Response.json({ assignees: call.body.assignees.map((login: string) => ({ login })) }, { status: 201 });
      return Response.json({ login: "x", body: "" });
    });
    return calls;
  }
  const ENV = { GITHUB_ORG: "elixpo", GITHUB_WRITE_TOKEN: "gw" } as never;
  const who = { id: "1", name: "Ayushman" };

  test("open, then assign the new issue in one go; the pasted skill goes in whole", async () => {
    const calls = github();
    const lines = await applyActions(ENV, [
      { tool: "open_issue", repo: "crumb", title: "Attach the repo-maintainer skill by default", body: "## Summary\nShip it by default.\n\n## The skill\n{{m1}}" },
      { tool: "assign", repo: "crumb.elixpo", number: "new", login: "Vivek" },
    ], "admin", who, { m1: SKILL });
    const created = calls.find((c) => c.url.endsWith("/repos/elixpo/crumb.elixpo/issues"))!;
    assert.ok(created.body.body.includes(SKILL), "the whole skill is in the body");
    assert.deepEqual(calls.find((c) => c.url.endsWith("/issues/598/assignees"))!.body, { assignees: ["ez-vivek"] });
    assert.ok(lines.length === 2 && lines.every((l) => l.startsWith("✅")), lines.join(" / "));
  });

  test("a description replacement keeps the long material whole", async () => {
    const calls = github();
    await applyActions(ENV, [{ tool: "edit_description", repo: "crumb.elixpo", number: 598, append: false, body: "## Summary\nS\n\n{{this}}" }], "admin", who, { this: SKILL });
    const patch = calls.find((c) => c.method === "PATCH")!;
    assert.equal(patch.body.body, `## Summary\nS\n\n${SKILL}`);
  });
});

describe("context the model doesn't lose", () => {
  const ENV = { DISCORD_BOT_TOKEN: "t" } as never;
  const STARTER = { id: "555", content: "<@900> let Divyanshu know I've added him as reviewer on 14 crumb PRs", author: { id: "42", username: "elixpo" } };

  test("a thread's first message is fetched from the parent channel (the type 21 placeholder)", async () => {
    const urls: string[] = [];
    mock.method(globalThis, "fetch", async (url: string) => {
      urls.push(String(url));
      if (String(url).endsWith("/channels/c1/messages/555")) return Response.json(STARTER);
      return Response.json([
        { id: "3", content: "change the narration to your language", author: { id: "42", username: "elixpo" } },
        { id: "2", content: "Passing this on in #review-requests.", author: { id: "900", bot: true } },
        { id: "1", type: 21, content: "", message_reference: { channel_id: "c1", message_id: "555" }, author: { id: "42" } },
      ]);
    });
    const { history } = await readThread(ENV, "555", "900", "3", { parent: "c1" });
    assert.match(history, /^\[m1\] elixpo: <@900> let Divyanshu know I've added him as reviewer on 14 crumb PRs/);
    assert.match(history, /\[m2\] Lumi: Passing this on/);
    assert.equal(urls.filter((u) => u.endsWith("/messages/555")).length, 1, "fetched once, not again for the parent check");
  });

  test("if the placeholder fell out of the window, the starter is still fetched through the parent", async () => {
    mock.method(globalThis, "fetch", async (url: string) => {
      if (String(url).endsWith("/channels/c1/messages/555")) return Response.json(STARTER);
      return Response.json([{ id: "9", content: "and now?", author: { id: "42", username: "elixpo" } }]);
    });
    const { history } = await readThread(ENV, "555", "900", "", { parent: "c1" });
    assert.match(history, /^\[m1\] elixpo: .*let Divyanshu know/);
    assert.match(history, /\[m2\] elixpo: and now\?/);
  });

  test("in a channel, the recent messages before the mention are read", async () => {
    const urls: string[] = [];
    mock.method(globalThis, "fetch", async (url: string) => {
      urls.push(String(url));
      return Response.json([{ id: "7", content: "the deploy failed on falera", author: { id: "5", username: "vivek" } }]);
    });
    const { history } = await readThread(ENV, "c1", "900", "8", { limit: 10, before: "8" });
    assert.equal(urls[0], "https://discord.com/api/v10/channels/c1/messages?limit=10&before=8");
    assert.match(history, /\[m1\] vivek: the deploy failed on falera/);
  });
});
