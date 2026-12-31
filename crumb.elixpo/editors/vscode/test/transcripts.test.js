const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { loadTranscript, saveTranscript, stillCurrent, suggestNext } = require("../out/transcripts");

test("a saved transcript keeps the story and drops output and tokens", async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "crumb-transcripts-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const messages = [
    { type: "chunk", kind: "thought", text: "Look" },
    { type: "chunk", kind: "thought", text: "ing" },
    { type: "tool", id: "t", title: "curl -H 'Bearer abcdefghijklmnop'", output: "secret", diffs: [{}] },
  ];
  await saveTranscript(folder, "s-1", { sent: [[1, "hi"]], messages });
  const saved = await loadTranscript(folder, "s-1");

  assert.deepEqual(saved.messages, [
    { type: "chunk", kind: "thought", text: "Looking" },
    { type: "tool", id: "t", title: "curl -H 'Bearer [redacted]'" },
  ]);
  assert.equal(stillCurrent(saved, ["hi"]), true);
  assert.equal(stillCurrent(saved, ["hi", "from the terminal"]), false);
  assert.equal(await loadTranscript(folder, "../s-1"), undefined);
});

test("the next message is suggested only when a rule fits", async () => {
  const say = (text) => [{ type: "chunk", kind: "message", text }];

  assert.equal(await suggestNext(say("Found it. Should I fix it? 👋"), "/nowhere"), "yes, go ahead");
  assert.equal(await suggestNext(say("The branch is main."), "/nowhere"), undefined);
});
