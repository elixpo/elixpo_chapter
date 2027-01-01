// The delegation notifications `crumb acp` sends (src/delegation.ts) and how
// the chat draws them (media/steps.js).

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  AGENT_REPORT,
  AGENT_STARTED,
  AgentTurns,
  DELEGATION,
  TURN_FINISHED,
  TURN_STARTED,
  delegationEvent,
  runningStatus,
  withDelegated,
} = require("../out/delegation");
const steps = require("../media/steps");
const { document } = require("./dom-stub");

const BRIEF = "Find every caller of `load_config` in crates/, list file and line, and report which ones ignore errors.";

test("the capability and methods match the CLI's", () => {
  assert.equal(DELEGATION, "com.elixpo.crumb/delegation");
  assert.deepEqual(
    [AGENT_STARTED, AGENT_REPORT, TURN_STARTED, TURN_FINISHED],
    ["_crumb/agent_started", "_crumb/agent_report", "_crumb/turn_started", "_crumb/turn_finished"],
  );
});

test("_crumb/agent_started gives the helper's row, other sessions and junk give nothing", () => {
  const params = {
    sessionId: "s1",
    agent: {
      id: "d1",
      title: "Config callers",
      brief: BRIEF,
      status: "working",
      activity: "Grep · load_config",
      tokens: 1200,
      model: "pollinations/openai",
      elapsedMs: 3000,
      write: false,
      files: ["crates/", 7],
    },
  };
  assert.deepEqual(delegationEvent(AGENT_STARTED, params, "s1"), {
    kind: "agent",
    agent: {
      id: "d1",
      title: "Config callers",
      brief: BRIEF,
      status: "working",
      activity: "Grep · load_config",
      tokens: 1200,
      model: "pollinations/openai",
      elapsedMs: 3000,
      write: undefined,
      files: ["crates/"],
    },
  });
  assert.equal(delegationEvent(AGENT_STARTED, params, "s2"), undefined);
  assert.equal(delegationEvent(AGENT_STARTED, params, undefined), undefined);
  assert.equal(delegationEvent(AGENT_STARTED, { sessionId: "s1", agent: { title: "no id" } }, "s1"), undefined);
  assert.equal(delegationEvent(AGENT_STARTED, null, "s1"), undefined);
  assert.equal(delegationEvent("_crumb/other", params, "s1"), undefined);
  const bare = delegationEvent(AGENT_STARTED, { sessionId: "s1", agent: { id: "d2", tokens: -1 } }, "s1").agent;
  assert.equal(bare.title, "d2");
  assert.equal(bare.status, "queued");
  assert.equal(bare.tokens, undefined);
});

test("_crumb/agent_report keeps the whole report and the changed files", () => {
  const report = "Three callers ignore errors.\n\n- a.rs:4\n- b.rs:9\n- c.rs:12";
  const event = delegationEvent(
    AGENT_REPORT,
    {
      sessionId: "s1",
      report: {
        id: "d1",
        title: "Config callers",
        status: "done",
        report,
        firstLine: "Three callers ignore errors.",
        tokens: 12400,
        model: "pollinations/openai",
        elapsedMs: 63000,
        changedFiles: ["src/a.rs", ""],
      },
    },
    "s1",
  );
  assert.equal(event.kind, "report");
  assert.equal(event.report.report, report);
  assert.deepEqual(event.report.changedFiles, ["src/a.rs"]);
  assert.equal(event.report.status, "done");
  const failed = delegationEvent(AGENT_REPORT, { sessionId: "s1", report: { id: "d2", status: "failed" } }, "s1");
  assert.deepEqual(
    [failed.report.title, failed.report.status, failed.report.report, failed.report.changedFiles],
    ["d2", "failed", "", undefined],
  );
});

test("an agent-started turn opens once, refuses during the user's turn, and closes with its reason or error", () => {
  assert.deepEqual(delegationEvent(TURN_STARTED, { sessionId: "s1", reason: "agent_report" }, "s1"), {
    kind: "turnStarted",
    reason: "agent_report",
  });
  assert.deepEqual(delegationEvent(TURN_FINISHED, { sessionId: "s1", stopReason: "end_turn" }, "s1"), {
    kind: "turnFinished",
    stopReason: "end_turn",
    error: undefined,
  });
  assert.deepEqual(delegationEvent(TURN_FINISHED, { sessionId: "s1", error: "model unreachable" }, "s1"), {
    kind: "turnFinished",
    stopReason: undefined,
    error: "model unreachable",
  });

  const turns = new AgentTurns();
  assert.equal(turns.finish(), false, "nothing to close");
  assert.equal(turns.start(true), false, "the user's own turn runs");
  assert.equal(turns.active, false);
  assert.equal(turns.start(false), true);
  assert.equal(turns.active, true);
  assert.equal(turns.start(false), false, "one at a time");
  assert.equal(turns.finish(), true);
  assert.equal(turns.active, false);
  assert.equal(turns.finish(), false, "closed once");
});

test("delegated helpers join the agent map unless the running view lists them", () => {
  assert.deepEqual(
    ["queued", "working", "done", "failed", "stopped"].map(runningStatus),
    ["running", "running", "done", "failed", "cancelled"],
  );
  const listed = [{ id: "agent:s1:3", name: "Config callers", kind: "agent", status: "running", title: "Config callers" }];
  const delegated = [
    { id: "d1", name: "Config callers", kind: "agent", status: "running", title: "Config callers" },
    { id: "d2", name: "Docs pass", kind: "agent", status: "done", title: "Docs pass" },
  ];
  assert.deepEqual(
    withDelegated(listed, delegated).map((item) => item.id),
    ["agent:s1:3", "d2"],
  );
  assert.deepEqual(
    withDelegated([], delegated).map((item) => item.id),
    ["d1", "d2"],
  );
});

test("a sub-agent's row goes from queued to working to done or stopped", () => {
  const card = steps.agentCard(document, { id: "d1", title: "Config callers", brief: BRIEF, status: "queued" });
  assert.equal(card.find("step-dot").className, "step-dot running");
  card.crumbUpdate({ status: "working", activity: "Grep · load_config" });
  assert.equal(card.find("step-dot").className, "step-dot running");
  assert.equal(card.find("subagent-activity").textContent, "Grep · load_config");
  card.crumbUpdate({ status: "done" });
  assert.equal(card.find("step-dot").className, "step-dot done");
  card.crumbUpdate({ status: "stopped" });
  assert.equal(card.find("step-dot").className, "step-dot stopped");
  assert.equal(steps.statusWord("stopped"), "stopped");
});

test("a report pill shows the whole report and links the files the helper changed", () => {
  const rendered = [];
  const chip = steps.reportChip(
    document,
    { title: "Config callers", status: "done", body: "Three callers ignore errors.\n\nDetails.", files: ["src/a.rs"] },
    (text) => {
      rendered.push(text);
      return text;
    },
  );
  assert.equal(chip.find("report-from").textContent, 'Report from "Config callers":');
  assert.equal(chip.find("report-line").textContent, "Three callers ignore errors.");
  const link = chip.find("file-link");
  assert.equal(link.dataset.path, "src/a.rs");
  assert.equal(link.textContent, "src/a.rs");
  chip.find("report-chip").dispatch("click");
  assert.deepEqual(rendered, ["Three callers ignore errors.\n\nDetails."]);
  const failed = steps.reportChip(document, { title: "x", status: "failed", body: "" }, (text) => text);
  assert.ok(failed.classList.contains("failed"));
  assert.equal(failed.find("report-files"), undefined);
});
