// The webview's HTML is built from untrusted agent text.

const assert = require("node:assert/strict");
const test = require("node:test");
const { escapeHtml, renderMarkdown } = require("../media/markdown");
const { linkify } = require("../media/links");

test("escapes every HTML metacharacter", () => {
  assert.equal(escapeHtml(`<a b="c" d='e'>&`), "&lt;a b=&quot;c&quot; d=&#39;e&#39;&gt;&amp;");
});

test("headings, lists and fenced code render the same with LF, CRLF or CR", () => {
  const lines = ["# Steps", "- Build", "", "1. Run", "", "```", "first", "second", "```"];
  const expected = renderMarkdown(lines.join("\n"));
  assert.equal(renderMarkdown(lines.join("\r\n")), expected);
  assert.equal(renderMarkdown(lines.join("\r")), expected);
});

test("markup in replies stays text, in prose, code, headings and lists", () => {
  const attack = "<img src=x onerror=alert(1)>";
  const source = [attack, "# " + attack, "- " + attack, "`" + attack + "`", "```", attack, "```"].join("\n");
  const html = renderMarkdown(source);
  assert.doesNotMatch(html, /<img/);
  assert.equal(html.match(/&lt;img/g).length, 5);
});

test("a fence's language cannot add attributes", () => {
  const html = renderMarkdown('```js" onmouseover="alert(1)\nx\n```');
  assert.match(html, /^<pre data-lang="js"><code>x<\/code><\/pre>$/);
});

test("only http links become anchors, and quotes cannot leave the href", () => {
  assert.doesNotMatch(renderMarkdown("[x](javascript:alert(1))"), /<a /);
  assert.doesNotMatch(renderMarkdown("[x](data:text/html,hi)"), /<a /);
  assert.equal(
    renderMarkdown('[x](https://e.test/"onclick="1)'),
    '<p><a href="https://e.test/&quot;onclick=&quot;1">x</a></p>',
  );
});

test("links file references but not URLs or code blocks", () => {
  assert.equal(
    linkify("see src/main.rs:4:2"),
    'see <a href="#" class="file-link" data-path="src/main.rs" data-line="4" data-col="2">src/main.rs:4:2</a>',
  );
  for (const html of ["and/or", "https://e.test/a/b.rs", "<pre><code>src/main.rs:4</code></pre>"]) {
    assert.equal(linkify(html), html);
  }
});
