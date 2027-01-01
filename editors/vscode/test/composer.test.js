// The composer's open-file chip and labels (media/composer.js).

const assert = require("node:assert/strict");
const test = require("node:test");
const { middleTruncate, fileChipState, packLabel, FILE_CHARS } = require("../media/composer");

test("short names are kept whole", () => {
  assert.equal(middleTruncate("main.rs", 22), "main.rs");
  assert.equal(middleTruncate("a".repeat(22), 22), "a".repeat(22));
});

test("long names lose their middle and keep the extension", () => {
  const cut = middleTruncate("agent_runtime_supervisor.rs", 16);
  assert.equal(cut, "agent_ru…isor.rs");
  assert.equal(Array.from(cut).length, 16);
  assert.ok(cut.endsWith(".rs"));
});

test("truncation counts characters, not UTF-16 units", () => {
  const cut = middleTruncate("😀😀😀😀😀😀😀😀😀😀", 5);
  assert.equal(Array.from(cut).length, 5);
  assert.equal(cut, "😀😀…😀😀");
  assert.equal(middleTruncate("long name", 1), "…");
});

test("the chip is hidden without an open file", () => {
  for (const active of [null, undefined, {}, { name: "" }]) {
    const state = fileChipState(active, [{ id: "1", kind: "file", label: "a", detail: "a" }]);
    assert.equal(state.hidden, true);
    assert.equal(state.included, false);
    assert.equal(state.shown.length, 1);
  }
});

test("an open file that is not attached is offered", () => {
  const items = [{ id: "1", kind: "file", label: "other.ts", detail: "src/other.ts" }];
  const state = fileChipState({ name: "chatView.ts", path: "src/chatView.ts" }, items);
  assert.equal(state.hidden, false);
  assert.equal(state.included, false);
  assert.equal(state.label, "chatView.ts");
  assert.match(state.title, /^src\/chatView\.ts\n/);
  assert.match(state.ariaLabel, /^Attach open file chatView\.ts$/);
  assert.deepEqual(state.shown, items);
});

test("an attached open file fills the chip and leaves the chip list", () => {
  const items = [
    { id: "1", kind: "selection", label: "chatView.ts:3-4", detail: "src/chatView.ts, lines 3-4" },
    { id: "2", kind: "file", label: "chatView.ts", detail: "src/chatView.ts" },
  ];
  const state = fileChipState({ name: "chatView.ts", path: "src/chatView.ts" }, items);
  assert.equal(state.included, true);
  assert.match(state.title, /Click to take it off/);
  assert.deepEqual(
    state.shown.map((item) => item.id),
    ["1"],
  );
});

test("a long open-file name is cut in the middle; the tooltip keeps the path", () => {
  const name = "a_really_long_module_name_for_tests.rs";
  const state = fileChipState({ name, path: `crates/x/src/${name}` }, []);
  assert.equal(Array.from(state.label).length, FILE_CHARS);
  assert.ok(state.label.includes("…"));
  assert.match(state.title, /crates\/x\/src\/a_really_long_module_name_for_tests\.rs/);
});

test("pack names drop the trailing Crumb", () => {
  assert.equal(packLabel("Balanced Crumb"), "Balanced");
  assert.equal(packLabel("Deep pack"), "Deep");
  assert.equal(packLabel("gpt-6"), "gpt-6");
  assert.equal(packLabel("Crumb"), "Crumb");
});

test("Up and Down walk through sent prompts and back to the draft", () => {
  const { historyStep } = require("../media/composer.js");
  const sent = ["first", "second", "third"];
  let state = { index: -1, draft: "" };
  let step = historyStep(sent, state, -1, "half typed");
  assert.equal(step.text, "third");
  step = historyStep(sent, step.state, -1, "third");
  assert.equal(step.text, "second");
  step = historyStep(sent, step.state, 1, "second");
  assert.equal(step.text, "third");
  step = historyStep(sent, step.state, 1, "third");
  assert.equal(step.text, "half typed");
  assert.equal(step.state.index, -1);
  assert.equal(historyStep(sent, step.state, 1, ""), null);
  assert.equal(historyStep([], state, -1, ""), null);
  assert.equal(historyStep(sent, { index: 0, draft: "" }, -1, "first"), null);
});

test("a selection in the open file names its line count on the chip", () => {
  const file = { name: "agent_runtime.rs", path: "crates/agent_runtime.rs" };
  assert.equal(fileChipState({ ...file, selection: 12 }, []).label, "12 lines selected");
  assert.equal(fileChipState({ ...file, selection: 1 }, []).label, "1 line selected");
  assert.equal(fileChipState(file, []).label, "agent_runtime.rs");
});
