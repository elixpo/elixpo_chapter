// Moving a running command to the background and the status a stopped one
// ends with: the running view's data (src/running.ts) and the chat's
// pairing of shell cards with foreground commands (media/steps.js).

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  BACKGROUND,
  canMoveToBackground,
  finalStatus,
  parseSnapshot,
  runningMethods,
  stoppedNotes,
} = require("../out/running");
const steps = require("../media/steps");

const SNAPSHOT = {
  items: [
    {
      id: "shell:s1:4",
      kind: "command",
      name: "cargo build --release",
      status: "running",
      activity: "running in the foreground",
      elapsedMs: 95_000,
      sessionId: "s1",
      backgroundable: true,
    },
    {
      id: "command:s1:2",
      kind: "command",
      name: "npm run dev",
      status: "cancelled",
      activity: "stopped by you (signal 9) · last: ready on :3000",
      elapsedMs: 65_000,
      sessionId: "s1",
    },
    { id: "agent:a", kind: "agent", name: "◆ Reviewer", status: "running", activity: "Reading", elapsedMs: 1, backgroundable: "yes" },
  ],
};

test("the method name matches the CLI's and is read from the capability", () => {
  assert.equal(BACKGROUND, "_crumb/background");
  const methods = runningMethods({
    "com.elixpo.crumb/running": { methods: ["_crumb/running", "_crumb/stop", "_crumb/running_output", "_crumb/background"] },
  });
  assert.ok(methods.has(BACKGROUND));
  const older = runningMethods({ "com.elixpo.crumb/running": { methods: ["_crumb/running", "_crumb/stop"] } });
  assert.equal(older.has(BACKGROUND), false, "an older Crumb cannot move commands");
});

test("only running foreground commands can move to the background", () => {
  const [shell, stopped, agent] = parseSnapshot(SNAPSHOT).items;
  assert.equal(shell.backgroundable, true);
  assert.equal(canMoveToBackground(shell), true);
  assert.equal(stopped.backgroundable, false);
  assert.equal(canMoveToBackground(stopped), false);
  assert.equal(agent.backgroundable, false, "only a literal true counts");
  assert.equal(canMoveToBackground({ backgroundable: true, status: "done" }), false);
});

test("a stopped command's final status says who stopped it, how it ended and its last line", () => {
  const [, stopped] = parseSnapshot(SNAPSHOT).items;
  assert.equal(finalStatus(stopped), "npm run dev · stopped by you (signal 9) · last: ready on :3000");
  assert.equal(
    finalStatus({ ...stopped, activity: "" }),
    "npm run dev · cancelled",
    "the status word when Crumb sends no activity",
  );
});

test("stop notes wait until the item has ended, then show once", () => {
  const items = parseSnapshot(SNAPSHOT).items;
  const stopping = new Set(["command:s1:2", "agent:a", "agent:gone"]);
  assert.deepEqual(stoppedNotes(stopping, items), ["npm run dev · stopped by you (signal 9) · last: ready on :3000"]);
  assert.deepEqual([...stopping], ["agent:a"], "still stopping; the vanished one is dropped");
  assert.deepEqual(stoppedNotes(stopping, items), []);
  const ended = items.map((item) => (item.id === "agent:a" ? { ...item, status: "cancelled", activity: "" } : item));
  assert.deepEqual(stoppedNotes(stopping, ended), ["◆ Reviewer · cancelled"]);
  assert.equal(stopping.size, 0);
});

test("running shell cards pair with the foreground command they name, else the oldest", () => {
  const items = [
    { id: "shell:s1:1", name: "npm test", backgroundable: true },
    { id: "shell:s1:2", name: "cargo build --release", backgroundable: true },
    { id: "command:s1:3", name: "make", backgroundable: false },
  ];
  assert.deepEqual(
    steps.pairForeground([{ title: "Run cargo build --release" }, { title: "Run something" }, { title: "Run more" }], items),
    ["shell:s1:2", "shell:s1:1", undefined],
  );
  assert.deepEqual(steps.pairForeground([{ title: "x" }], []), [undefined]);
  const long = [{ id: "shell:s1:9", name: "cargo test --workspace --all-targets -- --nocapt…", backgroundable: true }];
  assert.deepEqual(steps.pairForeground([{ title: "cargo test --workspace --all-targets -- --nocapture" }], long), [
    "shell:s1:9",
  ]);
  assert.deepEqual(steps.pairForeground(undefined, undefined), []);
});
