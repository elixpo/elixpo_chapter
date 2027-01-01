// A stylesheet with an unclosed block drops every rule after it, silently.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

test("every stylesheet closes each block it opens", () => {
  const media = path.join(__dirname, "..", "media");
  for (const name of fs.readdirSync(media).filter((file) => file.endsWith(".css"))) {
    const text = fs.readFileSync(path.join(media, name), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    let depth = 0;
    for (const character of text) {
      depth += character === "{" ? 1 : character === "}" ? -1 : 0;
      assert.ok(depth >= 0, `${name} closes a block it never opened`);
    }
    assert.equal(depth, 0, `${name} leaves ${depth} block(s) open`);
  }
});

test("the status line's rules never reach the message box, which is also .working", () => {
  const css = fs.readFileSync(path.join(__dirname, "..", "media", "theme.css"), "utf8");
  assert.doesNotMatch(css, /(^|[\s,}])\.working[\s{.]/m);
});
