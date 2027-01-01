// Checks on what arrives from links, the webview and the agent, and on how
// `crumb` is found.

const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { vscode } = require("./vscode-stub");
const { crumbCommand, withHint } = require("../out/chatView");
const { linkTarget } = require("../out/links");
const { planEntries, slashCommands, CommandLists } = require("../out/plan");
const { parseSnapshot } = require("../out/running");
const { parseSessionLink } = require("../out/sessionLinks");

test("finds crumb from the setting, else PATH", (t) => {
  const original = vscode.workspace.getConfiguration;
  t.after(() => (vscode.workspace.getConfiguration = original));
  assert.equal(crumbCommand(), "crumb");
  for (const [setting, expected] of [
    ["   ", "crumb"],
    [" /opt/crumb ", "/opt/crumb"],
    ["~/bin/crumb", `${os.homedir()}/bin/crumb`],
    ["~other/crumb", "~other/crumb"],
  ]) {
    vscode.workspace.getConfiguration = () => ({ get: () => setting });
    assert.equal(crumbCommand(), expected);
  }
});

test("suggests signing in for credential errors only", () => {
  assert.match(withHint("401 Unauthorized"), /Crumb: Sign In/);
  assert.equal(withHint("disk full"), "disk full");
});

test("reads a session link and refuses bad ones", () => {
  const link = (query, route = "/session") => parseSessionLink({ path: route, query });
  const cwd = path.join(os.tmpdir(), "a&b=c");
  assert.deepEqual(link(`id=abc_1&cwd=${cwd}`), { id: "abc_1", cwd });
  assert.deepEqual(link("id=abc"), { id: "abc", cwd: undefined });
  for (const bad of ["id=../x", "id=", `id=${"a".repeat(65)}`, "id=abc&cwd=relative", "id=abc&cwd=/a\0b"]) {
    assert.equal(typeof link(bad), "string", bad);
  }
  assert.equal(typeof link("id=abc", "/run"), "string");
});

test("checks file targets from the webview", () => {
  assert.equal(linkTarget({ path: 7 }), undefined);
  assert.equal(linkTarget({ path: "a\0b" }), undefined);
  assert.equal(linkTarget({ path: "a".repeat(1025) }), undefined);
  assert.deepEqual(linkTarget({ path: "a.rs", line: "3", col: -1, endLine: 1.5 }), {
    path: "a.rs",
    line: 3,
    col: undefined,
    endLine: undefined,
  });
});

test("cleans plan entries and commands", () => {
  assert.deepEqual(planEntries({ entries: "no" }), []);
  assert.deepEqual(planEntries({ entries: [null, { content: 1 }, { content: "x", status: "odd" }] }), [
    { content: "x", priority: "medium", status: "pending" },
  ]);
  const commands = slashCommands({
    availableCommands: [{ name: "/plan" }, { name: "plan" }, { name: "two words" }, null],
  });
  assert.deepEqual(commands, [{ name: "plan", description: "", hint: undefined }]);
});

test("keeps the command lists of recent sessions only", () => {
  const lists = new CommandLists();
  for (let index = 0; index < 5; index++) {
    lists.set(`s${index}`, [{ name: "a", description: "" }]);
  }
  assert.deepEqual(lists.get("s0"), []);
  assert.equal(lists.get("s4").length, 1);
});

test("a malformed running snapshot is empty", () => {
  for (const value of [undefined, null, 1, "x", { items: "no" }, { items: [null, 1, {}] }]) {
    assert.deepEqual(parseSnapshot(value).items, []);
  }
});

test("helper agents are read defensively from _meta or the raw input", () => {
  const { toolAgents, AGENTS_META } = require("../out/running");
  assert.equal(toolAgents({}), undefined);
  assert.deepEqual(toolAgents({ rawInput: { agents: [{ name: "Scout", task: "look around" }, 7, {}] } }), [
    {
      id: undefined,
      title: "Scout",
      brief: "look around",
      status: undefined,
      activity: undefined,
      tokens: undefined,
      model: undefined,
      elapsedMs: undefined,
    },
  ]);
  const [agent] = toolAgents({
    _meta: { [AGENTS_META]: [{ id: "a1", title: "Fixer", brief: "fix it", tokens: 5, elapsedMs: -1, model: 3 }] },
    rawInput: { agents: [{ name: "ignored" }] },
  });
  assert.equal(agent.title, "Fixer");
  assert.equal(agent.tokens, 5);
  assert.equal(agent.elapsedMs, undefined);
  assert.equal(agent.model, undefined);
  assert.equal(toolAgents({ rawInput: { tasks: ["do a thing"] } })[0].title, "Agent 1");
});
