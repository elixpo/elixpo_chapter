// The composer's `@` and `/` suggestions, the context ring's colour, the
// welcome screen's resume button and the blank-message check.

const assert = require("node:assert/strict");
const test = require("node:test");
require("./vscode-stub");
const { rankFiles, isSecretName, toSuggestion, MAX_SUGGESTIONS } = require("../out/fileSuggest");
const { canSend, messageText } = require("../out/compose");
const { latestSession } = require("../out/sessions");
const { keyMove, mentionQuery, requestTracker } = require("../media/suggest");
const composer = require("../media/composer");

const files = [
  "src/chatView.ts",
  "src/context.ts",
  "media/chat.js",
  "media/chat.css",
  "test/chat.test.js",
  "README.md",
  "src/deep/view/chart.ts",
].map(toSuggestion);
const paths = (list) => list.map((file) => file.path);

// ---- File suggestions (src/fileSuggest.ts) ---------------------------------

test("a path becomes a name and its folder", () => {
  assert.deepEqual(toSuggestion("src/deep/a.ts"), { name: "a.ts", folder: "src/deep", path: "src/deep/a.ts" });
  assert.deepEqual(toSuggestion("README.md"), { name: "README.md", folder: "", path: "README.md" });
  assert.deepEqual(toSuggestion("src\\win\\b.rs"), { name: "b.rs", folder: "src/win", path: "src/win/b.rs" });
});

test("name prefixes rank before name substrings, then path matches, then loose matches", () => {
  const ranked = paths(rankFiles(files, "chat"));
  // Prefix matches on the name, shortest path first.
  assert.deepEqual(ranked.slice(0, 4), ["media/chat.js", "media/chat.css", "src/chatView.ts", "test/chat.test.js"]);
  assert.ok(!ranked.includes("README.md"));
  assert.deepEqual(paths(rankFiles(files, "view")), ["src/chatView.ts", "src/deep/view/chart.ts"]);
  // Loose: c-t-x in order in the path.
  assert.deepEqual(paths(rankFiles(files, "cntx")), ["src/context.ts"]);
});

test("matching ignores case and surrounding spaces", () => {
  assert.deepEqual(paths(rankFiles(files, "  README ")), ["README.md"]);
  assert.deepEqual(paths(rankFiles(files, "readme")), ["README.md"]);
});

test("an empty query lists open editors first, in their order, then the rest by path", () => {
  const ranked = paths(rankFiles(files, "", ["src/context.ts", "README.md", "not/in/workspace.ts"]));
  assert.deepEqual(ranked.slice(0, 2), ["src/context.ts", "README.md"]);
  assert.deepEqual(ranked.slice(2), [...ranked.slice(2)].sort((a, b) => a.localeCompare(b)));
  assert.equal(ranked.length, files.length);
});

test("open editors win ties", () => {
  const ranked = paths(rankFiles(files, "chat", ["test/chat.test.js"]));
  assert.equal(ranked[0], "test/chat.test.js");
});

test("results are capped", () => {
  const many = Array.from({ length: 200 }, (_, index) => toSuggestion(`src/file${index}.ts`));
  assert.equal(rankFiles(many, "").length, MAX_SUGGESTIONS);
  assert.equal(rankFiles(many, "file", [], 7).length, 7);
});

test("secret files are never suggested", () => {
  for (const name of [".env", ".env.local", ".ENV.production", ".sops.yaml", ".sops.yml", "prod.sops.yaml", "secrets.sops.json", "server.pem", "tls.key", "id_ed25519", "id_rsa.pub"]) {
    assert.equal(isSecretName(name), true, name);
  }
  for (const name of ["env.ts", "environment.md", "keys.rs", "sops.md", "README.md", "monkey.txt", "valid_id.rs"]) {
    assert.equal(isSecretName(name), false, name);
  }
  const withSecrets = [...files, ...[".env", "config/.env.prod", ".sops.yaml", "deploy/id_rsa", "certs/a.pem"].map(toSuggestion)];
  for (const query of ["", "env", "sops", "id", "pem", "e"]) {
    const ranked = rankFiles(withSecrets, query);
    assert.ok(ranked.every((file) => !isSecretName(file.name)), `query ${JSON.stringify(query)}`);
  }
});

// ---- The popup (media/suggest.js) --------------------------------------------

test("Up and Down wrap; PageUp and PageDown stop at the ends", () => {
  assert.equal(keyMove("ArrowDown", 0, 3), 1);
  assert.equal(keyMove("ArrowDown", 2, 3), 0);
  assert.equal(keyMove("ArrowUp", 0, 3), 2);
  assert.equal(keyMove("ArrowUp", 2, 3), 1);
  assert.equal(keyMove("PageDown", 0, 30), 10);
  assert.equal(keyMove("PageDown", 25, 30), 29);
  assert.equal(keyMove("PageUp", 25, 30), 15);
  assert.equal(keyMove("PageUp", 4, 30), 0);
  assert.equal(keyMove("PageDown", 0, 30, 5), 5);
});

test("other keys and empty lists are not moves; a stale index is clamped", () => {
  assert.equal(keyMove("Enter", 0, 3), null);
  assert.equal(keyMove("a", 0, 3), null);
  assert.equal(keyMove("ArrowDown", 0, 0), null);
  assert.equal(keyMove("ArrowDown", 9, 3), 0);
  assert.equal(keyMove("ArrowUp", -4, 3), 2);
});

test("an @ at the start of a word opens a mention; the caret sets the query", () => {
  assert.deepEqual(mentionQuery("@", 1), { start: 0, query: "" });
  assert.deepEqual(mentionQuery("look at @src/ch", 15), { start: 8, query: "src/ch" });
  assert.deepEqual(mentionQuery("look at @chat and more", 13), { start: 8, query: "chat" });
  assert.deepEqual(mentionQuery("a\n@x", 4), { start: 2, query: "x" });
});

test("no mention without a word-starting @ before the caret", () => {
  assert.equal(mentionQuery("me@host", 7), null);
  assert.equal(mentionQuery("plain text", 10), null);
  assert.equal(mentionQuery("@chat done", 10), null);
  assert.equal(mentionQuery("", 0), null);
});

test("only the newest request's answer is shown", () => {
  const requests = requestTracker();
  const first = requests.next();
  const second = requests.next();
  assert.equal(requests.accepts(first), false);
  assert.equal(requests.accepts(second), true);
  requests.cancel();
  assert.equal(requests.accepts(second), false);
  const third = requests.next();
  assert.ok(third > second);
  assert.equal(requests.accepts(third), true);
  assert.equal(requests.accepts(undefined), false);
});

// ---- Composer helpers (media/composer.js) ------------------------------------

test("the attached open file's chip id is known, for its ×", () => {
  const items = [{ id: "7", kind: "file", label: "a.ts", detail: "src/a.ts" }];
  const state = composer.fileChipState({ name: "a.ts", path: "src/a.ts" }, items);
  assert.equal(state.attachedId, "7");
  assert.equal(state.removeLabel, "Remove a.ts");
  assert.equal(composer.fileChipState({ name: "b.ts", path: "src/b.ts" }, items).attachedId, "");
});

test("the context ring is green under half, amber from half, red from compaction", () => {
  assert.equal(composer.usageLevel(0).level, "low");
  assert.equal(composer.usageLevel(49).level, "low");
  assert.equal(composer.usageLevel(50).level, "mid");
  assert.equal(composer.usageLevel(79).level, "mid");
  assert.equal(composer.usageLevel(80).level, "high");
  assert.equal(composer.usageLevel(100).level, "high");
  assert.equal(composer.usageLevel(140).level, "high");
  assert.equal(composer.usageLevel(Number.NaN).level, "low");
  assert.equal(composer.usageLevel(62).text, "62% used · compacts at 80%");
  assert.match(composer.usageLevel(85).text, /^85% used · compaction is due/);
});

test("Resume last session shows only with an earlier session, with its title", () => {
  assert.equal(composer.resumeStarter(null).hidden, true);
  assert.equal(composer.resumeStarter({ show: false, title: "x" }).hidden, true);
  const plain = composer.resumeStarter({ show: true });
  assert.equal(plain.hidden, false);
  assert.equal(plain.label, "Resume last session");
  assert.equal(plain.detail, "");
  const titled = composer.resumeStarter({ show: true, title: "  Fix the flaky login test " });
  assert.equal(titled.detail, "Fix the flaky login test");
  assert.equal(titled.ariaLabel, "Resume last session: Fix the flaky login test");
  const long = composer.resumeStarter({ show: true, title: "x".repeat(90) });
  assert.ok(Array.from(long.detail).length <= 40);
});

test("the newest earlier session is the one resumed", () => {
  const sessions = [
    { sessionId: "old", cwd: "/w", title: "Old", updatedAt: "2026-12-01T10:00:00Z" },
    { sessionId: "now", cwd: "/w", title: "Current", updatedAt: "2027-01-01T10:00:00Z" },
    { sessionId: "mid", cwd: "/w", title: " Fix login ", updatedAt: "2026-12-20T10:00:00Z" },
  ];
  assert.deepEqual(latestSession(sessions, "now"), { sessionId: "mid", title: "Fix login" });
  assert.deepEqual(latestSession(sessions, undefined), { sessionId: "now", title: "Current" });
  assert.deepEqual(latestSession([{ sessionId: "a", cwd: "/w" }], undefined), { sessionId: "a" });
  assert.equal(latestSession([], undefined), undefined);
  assert.equal(latestSession([{ sessionId: "now", cwd: "/w" }], "now"), undefined);
});

// ---- No blank messages ---------------------------------------------------------

test("the webview sends text, or attachments alone only when Crumb is idle", () => {
  for (const blank of ["", " ", "\n\t  \n", undefined, null]) {
    assert.equal(composer.canSend(blank, 0, false), false);
    assert.equal(composer.canSend(blank, 0, true), false);
    // A follow-up while Crumb works needs words.
    assert.equal(composer.canSend(blank, 2, true), false);
    assert.equal(composer.canSend(blank, 2, false), true);
  }
  assert.equal(composer.canSend(" hi ", 0, false), true);
  assert.equal(composer.canSend("hi", 0, true), true);
});

test("the extension rejects blank text whatever the webview sent", () => {
  for (const blank of ["", "   ", "\n\n", undefined, null, 42, {}, ["x"]]) {
    assert.equal(messageText(blank), "");
    assert.equal(canSend(blank, 0), false);
  }
  assert.equal(canSend("", 1), true);
  assert.equal(messageText("  run the tests \n"), "run the tests");
  assert.equal(canSend(" go ", 0), true);
});
