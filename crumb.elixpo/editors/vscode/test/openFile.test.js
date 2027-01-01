const test = require("node:test");
const assert = require("node:assert");
const { openFileNote, withoutOpenFileNote } = require("../out/openFile");

test("the note names the open file and the selected lines", () => {
  assert.strictEqual(openFileNote(undefined), undefined);
  assert.match(openFileNote("docs/faq.md"), /`docs\/faq\.md` open in the editor\./);
  assert.match(openFileNote("a.rs", { start: 3, end: 9 }), /with lines 3-9 selected/);
  assert.match(openFileNote("a.rs", { start: 4, end: 4 }), /with line 4 selected/);
});

test("a replayed message shows only what the user typed", () => {
  const note = openFileNote("faq.md");
  assert.strictEqual(withoutOpenFileNote(`what's in this file?\n\n${note}`), "what's in this file?");
  assert.strictEqual(withoutOpenFileNote(`${note}\n\nhello`), "hello");
  assert.strictEqual(withoutOpenFileNote("plain"), "plain");
});

test("a replayed message drops attached file contents and keeps their names", () => {
  const { replayedUserMessage } = require("../out/openFile");
  const raw =
    'check how many times "program" appears in @elixpo/README.md\n\n' +
    '<context uri="file:///home/u/gsoc/elixpo/README.md">\n<p align="center">\n# Elixpo\n</context>';
  assert.deepStrictEqual(replayedUserMessage(raw), {
    text: 'check how many times "program" appears in @elixpo/README.md',
    files: ["README.md"],
  });
  assert.deepStrictEqual(replayedUserMessage("look\n\n[main.rs](file:///w/src/main.rs)"), { text: "look", files: ["main.rs"] });
  assert.deepStrictEqual(replayedUserMessage("see [docs](https://example.com)"), { text: "see [docs](https://example.com)", files: [] });
});
