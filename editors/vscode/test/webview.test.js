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

// ---- Step rows, the queue and the agent map (media/steps.js) ----------------

const steps = require("../media/steps");
const { document } = require("./dom-stub");

test("a queued message is drawn in its own box with send-now and remove", () => {
  const posted = [];
  const row = steps.queuedNode(document, { id: 7, text: "<b>also run the tests</b>" }, (message) => posted.push(message));
  assert.equal(row.className, "queued");
  assert.equal(row.dataset.id, "7");
  // Text only: the markup is not parsed.
  assert.equal(row.find("queued-text").textContent, "<b>also run the tests</b>");
  row.find("queued-remove").dispatch("click");
  row.find("queued-now").dispatch("click");
  assert.deepEqual(posted, [
    { type: "queue", action: "remove", id: 7 },
    { type: "queue", action: "now", id: 7 },
  ]);
  assert.equal(row.find("queued-remove").getAttribute("aria-label"), "Remove queued message");
});

test("status dots pulse while running, green when done, red when failed, grey otherwise", () => {
  assert.equal(steps.dotClass("pending"), "step-dot running");
  assert.equal(steps.dotClass("in_progress"), "step-dot running");
  assert.equal(steps.dotClass("running"), "step-dot running");
  assert.equal(steps.dotClass("waiting_for_approval"), "step-dot waiting");
  assert.equal(steps.dotClass("completed"), "step-dot done");
  assert.equal(steps.dotClass("done"), "step-dot done");
  assert.equal(steps.dotClass("failed"), "step-dot failed");
  assert.equal(steps.dotClass("cancelled"), "step-dot stopped");
  assert.equal(steps.dotClass(undefined), "step-dot stopped");
  const dot = steps.dotNode(document, "in_progress");
  steps.setDot(dot, "failed");
  assert.equal(dot.className, "step-dot failed");
  assert.equal(dot.getAttribute("aria-label"), "Failed");
});

test("diff line counts skip the shared start and end", () => {
  assert.deepEqual(pick(steps.diffStats("a\nb\nc\n", "a\nB\nc\n")), { added: 1, removed: 1 });
  // A new file: every line is added, and the last line break adds none.
  assert.deepEqual(pick(steps.diffStats(undefined, "one\ntwo\nthree\n")), { added: 3, removed: 0 });
  assert.deepEqual(pick(steps.diffStats("x\ny\n", "")), { added: 0, removed: 2 });
  assert.deepEqual(pick(steps.diffStats("a\r\nb\r\n", "a\nb\nc\n")), { added: 1, removed: 0 });
  assert.deepEqual(pick(steps.diffStats("same\n", "same\n")), { added: 0, removed: 0 });
  // Repeated lines are not counted twice.
  assert.deepEqual(pick(steps.diffStats("a\na\n", "a\na\na\n")), { added: 1, removed: 0 });
  assert.deepEqual(
    steps.diffTotals([
      { path: "a", oldText: "1\n2\n", newText: "1\n3\n4\n" },
      { path: "b", newText: "x\n" },
    ]),
    { added: 3, removed: 1 },
  );
  assert.equal(steps.foldSummary(3, 4, 1), "3 steps · +4 −1 lines");
  assert.equal(steps.foldSummary(1, 0, 0), "1 step");
});

function pick({ added, removed }) {
  return { added, removed };
}

test("the copy button copies the exact command and says Copied for a moment", async () => {
  const copied = [];
  const block = steps.commandBlock(document, "cargo fmt --all", (text) => copied.push(text));
  const button = block.find("copy-button");
  assert.equal(button.textContent, steps.COPY);
  assert.equal(block.find("command").textContent, "cargo fmt --all");
  block.crumbSet("cargo  test -- --nocapture 'a b'");
  await Promise.all(button.dispatch("click"));
  assert.deepEqual(copied, ["cargo  test -- --nocapture 'a b'"]);
  assert.equal(button.textContent, "Copied");
  assert.ok(button.classList.contains("copied"));
  const quick = steps.copyButton(document, "ls", () => undefined, 5);
  await Promise.all(quick.dispatch("click"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(quick.textContent, "Copy");
});

test("step names are short and fall back to the tool's own name", () => {
  assert.equal(steps.stepName("execute", "run_command"), "Bash");
  assert.equal(steps.stepName("execute", "powershell"), "PowerShell");
  assert.equal(steps.stepName("edit", "edit_file"), "Edit");
  assert.equal(steps.stepName("mcp", "mcp__github__list_issues"), "Github · list issues");
  assert.equal(steps.stepName("other", ""), "Tool");
});

const TEAM_REPORT = [
  "Team t1 report",
  "Objective: tidy the build",
  "",
  "🐼 Scout [complete]:",
  "Found **two** stale imports.",
  "Both in src/lib.rs.",
  "changed files: src/lib.rs",
  "",
  "🦊 Fixer [failed]:",
  "Could not run the tests.",
  "",
  "Notes:",
  "one helper ran out of budget",
  "",
  "Parent action: reconcile agreements, conflicts, and evidence into one final response.",
].join("\n");

test("helper reports are read from a team report, notes and the parent's line left out", () => {
  const reports = steps.parseReports(TEAM_REPORT);
  assert.deepEqual(
    reports.map(({ title, status }) => [title, status]),
    [
      ["Scout", "complete"],
      ["Fixer", "failed"],
    ],
  );
  assert.equal(reports[0].body, "Found **two** stale imports.\nBoth in src/lib.rs.\nchanged files: src/lib.rs");
  assert.equal(reports[1].body, "Could not run the tests.");
  assert.deepEqual(steps.parseReports("plain tool output\nnothing here"), []);
});

test("a report chip opens to the whole report and folds again", () => {
  const [report] = steps.parseReports(TEAM_REPORT);
  const rendered = [];
  const chip = steps.reportChip(document, report, (text) => {
    rendered.push(text);
    return `<p>${text}</p>`;
  });
  const button = chip.find("report-chip");
  const body = chip.find("report-body");
  assert.equal(chip.find("report-from").textContent, 'Report from "Scout":');
  assert.equal(chip.find("report-line").textContent, "Found **two** stale imports.");
  assert.equal(body.hidden, true);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  button.dispatch("click");
  assert.equal(body.hidden, false);
  assert.equal(button.getAttribute("aria-expanded"), "true");
  assert.ok(chip.classList.contains("open"));
  // Nothing is dropped: the whole report is rendered.
  assert.deepEqual(rendered, [report.body]);
  button.dispatch("click");
  assert.equal(body.hidden, true);
  assert.equal(button.getAttribute("aria-expanded"), "false");
  assert.ok(!chip.classList.contains("open"));
  button.dispatch("click");
  assert.equal(rendered.length, 1, "rendered once");
});

test("Tab takes the suggestion only into an empty box", () => {
  assert.equal(steps.acceptSuggestion("", "run cargo test"), "run cargo test");
  // Real text keeps Tab's usual job.
  assert.equal(steps.acceptSuggestion("fix the", "run cargo test"), null);
  assert.equal(steps.acceptSuggestion("", ""), null);
  assert.equal(steps.acceptSuggestion("", undefined), null);
});

test("the message box is plain when idle, focused while typing, working while Crumb works", () => {
  assert.deepEqual(steps.composerClasses(false, false), []);
  assert.deepEqual(steps.composerClasses(true, false), ["focused"]);
  assert.deepEqual(steps.composerClasses(false, true), ["working"]);
  assert.deepEqual(steps.composerClasses(true, true), ["focused", "working"]);
});

test("a helper agent shows its title, activity and a two-line brief that expands", () => {
  const brief = ["Map the memory store.", "List every public function.", "Note the tests.", "Report sizes."].join("\n");
  const card = steps.agentCard(document, {
    title: "Memory scout",
    brief,
    status: "in_progress",
    activity: "Bash · ls crates/crumb-memory/src/store && wc -l",
  });
  assert.equal(card.find("subagent-kind").textContent, "Agent");
  assert.equal(card.find("subagent-title").textContent, "Memory scout");
  assert.equal(card.find("subagent-activity").textContent, "Bash · ls crates/crumb-memory/src/store && wc -l");
  assert.equal(card.find("step-dot").className, "step-dot running");
  const text = card.find("subagent-brief");
  const more = card.find("subagent-more");
  assert.equal(text.textContent, "Map the memory store.\nList every public function.");
  assert.equal(more.textContent, "2 more lines ⌄");
  more.dispatch("click");
  assert.equal(text.textContent, brief);
  assert.equal(more.textContent, "Show less ⌃");
  more.dispatch("click");
  assert.equal(more.textContent, "2 more lines ⌄");
  // A later report keeps what it does not repeat.
  card.crumbUpdate({ status: "done", tokens: 12400, elapsedMs: 41000, model: "pollinations/openai" });
  assert.equal(card.find("step-dot").className, "step-dot done");
  assert.equal(card.find("subagent-title").textContent, "Memory scout");
  assert.equal(card.find("subagent-meta").textContent, "openai · 12.4k tokens · 41s");
  const short = steps.agentCard(document, { title: "Quick", brief: "one line" });
  assert.equal(short.find("subagent-more").hidden, true);
});

test("a shell step's output keeps its exit code and the text worth showing", () => {
  assert.deepEqual(steps.shellOutput("exit: 0\nstdout:\n7564\n\nstderr:\n"), { code: 0, body: "7564" });
  assert.deepEqual(steps.shellOutput("exit: 1\nstdout:\n\nstderr:\nno such file\n"), { code: 1, body: "no such file" });
  assert.deepEqual(steps.shellOutput("plain text\n"), { code: null, body: "plain text" });
  assert.deepEqual(steps.shellOutput(undefined), { code: null, body: "" });
});

test("long command output folds to its first and last lines", () => {
  const text = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  const folded = steps.foldLines(text, 6, 5);
  assert.equal(folded.head.split("\n").length, 6);
  assert.equal(folded.hidden, 19);
  assert.equal(folded.tail.split("\n")[4], "line 30");
  assert.equal(steps.foldLines("a\nb\nc", 6, 5), null);
});

test("Markdown tables, quotes, nested and task lists render; unsafe links do not open", () => {
  const { renderMarkdown } = require("../media/markdown.js");
  const table = renderMarkdown("| Signer | Date |\n|---|--:|\n| Anwesha | 2026-12-21 |\n| Vivek \\| Y | 2026-12-19 |");
  assert.match(table, /<table><thead><tr><th>Signer<\/th><th style="text-align:right">Date<\/th><\/tr><\/thead>/);
  assert.match(table, /<td>Vivek \| Y<\/td>/);
  assert.equal((table.match(/<tr>/g) || []).length, 3);
  assert.match(renderMarkdown("> quoted **bold**"), /<blockquote><p>quoted <strong>bold<\/strong><\/p><\/blockquote>/);
  const list = renderMarkdown("- one\n  - inner\n- [x] done\n3. three");
  assert.match(list, /<ul><li>one<ul><li>inner<\/li><\/ul><\/li><li class="task"><input type="checkbox" disabled checked> done<\/li><\/ul>/);
  assert.match(list, /<ol start="3"><li>three<\/li><\/ol>/);
  assert.match(renderMarkdown("[site](https://a.b/c) and [copies](/agreements/)"), /<a href="https:\/\/a.b\/c"[^>]*>site<\/a> and <span class="md-link" title="\/agreements\/">copies<\/span>/);
  assert.match(renderMarkdown("[x](javascript:alert(1))"), /<span class="md-link"/);
  assert.match(renderMarkdown("~~old~~ __new__ _em_ snake_case_name"), /<del>old<\/del> <strong>new<\/strong> <em>em<\/em> snake_case_name/);
  assert.doesNotMatch(renderMarkdown("<img src=x onerror=alert(1)>"), /<img/);
});

test("tasks: a new task is noticed by its text, and progress counts done ones", () => {
  const plan = require("../media/plan.js");
  const one = [{ content: "Read the README", status: "completed" }];
  const two = [...one, { content: "Write the summary", status: "in_progress" }];
  assert.deepEqual(plan.added([], one).map((entry) => entry.content), ["Read the README"]);
  assert.deepEqual(plan.added(one, two).map((entry) => entry.content), ["Write the summary"]);
  assert.equal(plan.added(two, two).length, 0);
  assert.equal(plan.progress(two), "1 of 2 done");
  assert.equal(plan.progress([]), "");
});

test("a link whose label is code shows the code, not a placeholder", () => {
  const html = renderMarkdown("[`agent_runtime.rs`](crates/crumb-cli/src/agent_runtime.rs) is the bridge");
  assert.match(html, /<code>agent_runtime\.rs<\/code>/);
  assert.doesNotMatch(html, /\u0000/);
});
