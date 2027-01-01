const assert = require("node:assert/strict");
const test = require("node:test");
const { branchMenu, droppedMessages, restoredSummary } = require("../out/branching");

test("the message menu shows only what the connected Crumb advertises", () => {
  assert.deepEqual(branchMenu({}), { rewind: false, rewindCode: false, fork: false });
  assert.deepEqual(branchMenu({ "com.elixpo.crumb/edit-message": true }), {
    rewind: true,
    rewindCode: false,
    fork: false,
  });
  assert.deepEqual(
    branchMenu({
      "com.elixpo.crumb/edit-message": true,
      "com.elixpo.crumb/rewind-code": true,
      "com.elixpo.crumb/fork": true,
    }),
    { rewind: true, rewindCode: true, fork: true },
  );
  // Code rewind rides on the conversation rewind.
  assert.equal(branchMenu({ "com.elixpo.crumb/rewind-code": true }).rewindCode, false);
  assert.equal(branchMenu({ "com.elixpo.crumb/fork": "yes" }).fork, false);
});

test("rewind drops the chosen message; fork keeps it and its reply", () => {
  const sent = new Map([
    [7, "third"],
    [1, "first"],
    [4, "second"],
  ]);
  assert.deepEqual(droppedMessages(sent, 4, "rewind"), ["second", "third"]);
  assert.deepEqual(droppedMessages(sent, 4, "fork"), ["third"]);
  assert.deepEqual(droppedMessages(sent, 7, "fork"), []);
  assert.deepEqual(droppedMessages(sent, 1, "rewind"), ["first", "second", "third"]);
});

test("a code rewind is summed up in one line", () => {
  assert.equal(restoredSummary(undefined), "No file changes to restore.");
  assert.equal(restoredSummary({ restored: ["a.txt"], removed: [], skipped: [] }), "Code rewound: 1 file restored.");
  assert.equal(
    restoredSummary({ restored: ["a"], removed: ["b"], skipped: [{ path: "c", reason: "changed" }] }),
    "Code rewound: 2 files restored, 1 left alone because they changed since Crumb edited them.",
  );
});
