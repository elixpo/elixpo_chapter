// The chat's status pieces (media/status.js) and the retry notice the
// extension reads (src/providerRetry.ts).

const assert = require("node:assert/strict");
const test = require("node:test");
const status = require("../media/status");
const { RETRY_CAPABILITY, RETRY_NOTICE, RETRY_NOW, retryNotice } = require("../out/providerRetry");
const { document } = require("./dom-stub");

const EXPIRES = "2027-01-01T00:05:00Z";
const AT = Date.parse(EXPIRES);
const cache = { expiresAt: EXPIRES, ttlSeconds: 300 };

test("durations and token counts read like Claude Code's", () => {
  assert.equal(status.duration(45_000), "45s");
  assert.equal(status.duration(12 * 60_000), "12m");
  assert.equal(status.duration((9 * 60 + 27) * 60_000), "9h 27m");
  assert.equal(status.duration(50 * 3_600_000), "2d 2h");
  assert.equal(status.tokens(950), "950");
  assert.equal(status.tokens(344_123), "344k");
  assert.equal(status.tokens(1_200_000), "1.2M");
  assert.equal(status.tokens(2_000_000), "2M");
});

test("the idle card waits for the cache to run out and a large context", () => {
  assert.equal(status.idleNotice(cache, 344_000, AT - 1), null);
  assert.equal(status.idleNotice(null, 344_000, AT), null);
  assert.equal(status.idleNotice(cache, 5_000, AT + 1), null);
  // Written five minutes before it expired; nine hours and 27 minutes ago.
  const idle = status.idleNotice(cache, 344_000, AT - 300_000 + (9 * 60 + 27) * 60_000);
  assert.equal(idle.title, "Cache expired");
  assert.equal(idle.idle, "Idle 9h 27m");
  assert.equal(idle.line, "Your next message re-reads about 344k tokens.");
  assert.equal(idle.key, EXPIRES);
});

test("the idle card offers compacting, a new chat and dismissing", () => {
  const posted = [];
  let dismissed = 0;
  const notice = status.idleNotice(cache, 344_000, AT + 60_000);
  const card = status.idleCard(document, notice, {}, (message) => posted.push(message), () => dismissed++);
  assert.match(card.textContent, /Cache expired/);
  assert.match(card.textContent, /re-reads about 344k tokens/);
  const buttons = card.find("status-card-actions").children;
  assert.deepEqual(
    buttons.map((button) => button.textContent),
    ["Compact first", "Start new chat"],
  );
  buttons[0].dispatch("click");
  buttons[1].dispatch("click");
  card.find("status-card-close").dispatch("click");
  assert.deepEqual(posted, [{ type: "compact" }, { type: "newSession" }]);
  assert.equal(dismissed, 3);
});

test("the compaction divider shows progress, then the drop and the summary", () => {
  assert.equal(status.compactLabel({ pending: true }), "Compacting…");
  assert.equal(status.compactLabel({ before: 344_000, after: 12_000 }), "Conversation compacted · 344k → 12k tokens");
  assert.equal(status.compactLabel({ text: "Compacted" }), "Conversation compacted");
  const divider = status.compactDivider(document);
  assert.ok(divider.classList.contains("pending"));
  assert.equal(divider.find("compact-label").textContent, "Compacting…");
  const toggle = divider.find("compact-toggle");
  assert.equal(toggle.hidden, true);
  divider.crumbSet({ before: 344_000, after: 12_000, summary: "Set up the parser." });
  assert.ok(!divider.classList.contains("pending"));
  assert.equal(toggle.hidden, false);
  const summary = divider.find("compact-summary");
  assert.equal(summary.hidden, true);
  toggle.dispatch("click");
  assert.equal(summary.hidden, false);
  assert.equal(summary.textContent, "Set up the parser.");
  assert.equal(toggle.textContent, "Hide summary");
});

test("a finished agent is one quiet row that opens to its report", () => {
  const row = status.agentRow(
    document,
    { title: "Replay full sessions with steps", status: "done", body: "All done.", files: ["src/a.ts"] },
    (markdown) => `<p>${markdown}</p>`,
  );
  assert.equal(row.find("agent-done-kind").textContent, "Agent");
  assert.equal(row.find("agent-done-title").textContent, '"Replay full sessions with steps"');
  assert.equal(row.find("agent-done-end").textContent, "Finished");
  const body = row.find("agent-done-body");
  assert.equal(body.hidden, true);
  row.find("agent-done-row").dispatch("click");
  assert.equal(body.hidden, false);
  assert.equal(body.innerHTML, "<p>All done.</p>");
  assert.deepEqual(status.agentEnd("failed"), ["Failed", "failed"]);
  assert.deepEqual(status.agentEnd("cancelled"), ["Stopped", "stopped"]);
  assert.deepEqual(status.agentEnd("complete"), ["Finished", "finished"]);
  const failed = status.agentRow(document, { title: "x", status: "failed", body: "" }, (text) => text);
  assert.ok(failed.classList.contains("failed"));
});

test("network and server failures are told apart from other errors", () => {
  assert.equal(status.failureKind("model provider failed: Pollinations is unavailable"), "offline");
  assert.equal(status.failureKind("model provider failed: Pollinations request failed with HTTP 503 Service Unavailable"), "server");
  assert.equal(status.failureKind("HTTP 429 Too Many Requests"), "rate_limited");
  assert.equal(status.failureKind("model provider failed: Pollinations request timed out"), "timeout");
  assert.equal(status.failureKind("Pollinations credential is unavailable"), null);
  assert.equal(status.failureKind("the tool failed"), null);
  assert.equal(
    status.failureDetail("model provider failed: could not reach https://gen.pollinations.ai/v1 now\nstack"),
    "could not reach now",
  );
});

test("the retry card counts down, then offers to try again", () => {
  const posted = [];
  const card = status.retryCard(document, (message) => posted.push(message));
  const state = { kind: "offline", attempt: 2, maxAttempts: 10, retryInMs: 4000, at: 1_000 };
  card.crumbSet(state, 1_000);
  assert.equal(card.find("status-card-title").textContent, "No internet connection");
  assert.equal(card.find("status-card-line").textContent, "Retrying in 4s · attempt 2 of 10");
  card.crumbSet(state, 3_500);
  assert.equal(card.find("status-card-line").textContent, "Retrying in 2s · attempt 2 of 10");
  card.crumbSet(state, 9_000);
  assert.equal(card.find("status-card-line").textContent, "Retrying now · attempt 2 of 10");
  const [now, stop, again] = card.find("status-card-actions").children;
  assert.equal(again.hidden, true);
  now.dispatch("click");
  stop.dispatch("click");
  card.crumbSet({ failed: true, kind: "server", detail: "HTTP 503 at https://example.test/v1" }, 9_000);
  assert.ok(card.classList.contains("failed"));
  assert.equal(card.find("status-card-title").textContent, "Server error");
  assert.doesNotMatch(card.textContent, /https?:/);
  assert.equal(now.hidden, true);
  assert.equal(again.hidden, false);
  again.dispatch("click");
  assert.deepEqual(posted, [{ type: "retryNow" }, { type: "cancel" }, { type: "retryPrompt" }]);
  assert.equal(status.retryText({ kind: "rate_limited", attempt: 3, retryInMs: 0 }, 0).title, "Rate limited");
});

test("the extension reads the CLI's retry notices for its own session", () => {
  assert.equal(RETRY_CAPABILITY, "com.elixpo.crumb/retry");
  assert.equal(RETRY_NOTICE, "_crumb/retry");
  assert.equal(RETRY_NOW, "_crumb/retry_now");
  const params = { sessionId: "s1", kind: "rate_limited", attempt: 3, maxAttempts: 10, retryInMs: 4000, status: 429, message: "HTTP 429" };
  assert.deepEqual(retryNotice(RETRY_NOTICE, params, "s1"), {
    kind: "rate_limited",
    attempt: 3,
    maxAttempts: 10,
    retryInMs: 4000,
    message: "HTTP 429",
  });
  assert.equal(retryNotice(RETRY_NOTICE, params, "s2"), undefined);
  assert.equal(retryNotice("_crumb/agent_report", params, "s1"), undefined);
  assert.equal(retryNotice(RETRY_NOTICE, { ...params, kind: "weird", retryInMs: -1 }, "s1").kind, "server");
});
