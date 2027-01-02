const assert = require("node:assert/strict");
const test = require("node:test");
const { mentionParts } = require("../media/inlineMentions.js");

test("file mentions are picked out of the text", () => {
  assert.deepEqual(mentionParts("and the @README.md file"), [
    { text: "and the ", mention: false },
    { text: "@README.md", mention: true },
    { text: " file", mention: false },
  ]);
  assert.deepEqual(mentionParts("@src/a.rs, ok"), [
    { text: "@src/a.rs", mention: true },
    { text: ", ok", mention: false },
  ]);
});

test("emails and bare handles are not mentions", () => {
  assert.deepEqual(mentionParts("mail me@x.com or @alice"), [{ text: "mail me@x.com or @alice", mention: false }]);
  assert.deepEqual(mentionParts(""), []);
});
