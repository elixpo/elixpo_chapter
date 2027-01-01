// Coming back after a crash: the session record, the recovery decision, the
// restart backoff and where the first message goes.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {
  CONTINUE_PROMPT,
  RECORD_KEY,
  RESTART_DELAYS_MS,
  BUSY_RETRY_MS,
  BUSY_WAITING_TEXT,
  RestartBudget,
  SESSION_BUSY,
  STALE_AFTER_MS,
  SessionRecord,
  isContinue,
  isSessionBusy,
  recoveryFor,
  restartWithBackoff,
  retryWhileBusy,
  routeMessage,
} = require("../out/recovery");
const { bannerNode } = require("../media/recovery");
const { document } = require("./dom-stub");

/** A workspaceState stand-in. */
function memento() {
  const values = new Map();
  return {
    values,
    get: (key) => values.get(key),
    update: async (key, value) => {
      if (value === undefined) {
        values.delete(key);
      } else {
        values.set(key, value);
      }
    },
  };
}

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crumb-recovery-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "nested", "active-session.json");
}

const HOUR = 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function record(fields = {}) {
  return { sessionId: "s1", folder: "/w", turnInProgress: false, lastActive: NOW, cleanShutdown: false, ...fields };
}

// ---- The record ------------------------------------------------------------

test("the record follows a session through turns, a new chat and a clean shutdown", (t) => {
  const store = memento();
  const file = tempFile(t);
  let now = NOW;
  const kept = new SessionRecord(store, file, () => now);
  assert.equal(kept.get(), undefined);

  kept.opened("s1", "/w");
  assert.deepEqual(kept.get(), record());
  assert.deepEqual(store.values.get(RECORD_KEY), record());

  now += 1000;
  kept.turnStarted();
  assert.deepEqual(kept.get(), record({ turnInProgress: true, lastActive: NOW + 1000 }));
  kept.turnEnded();
  assert.equal(kept.get().turnInProgress, false);

  // Reopened after a crash with its turn cut off: still marked until the next turn.
  kept.opened("s1", "/w", true);
  assert.equal(kept.get().turnInProgress, true);

  kept.closed();
  assert.equal(kept.get(), undefined);
  assert.equal(fs.existsSync(file), false);
  assert.equal(store.values.has(RECORD_KEY), false);

  kept.opened("s2", "/w");
  kept.turnStarted();
  kept.shutdown();
  // A turn cut off by the window closing stays marked; later writes are ignored.
  kept.turnEnded();
  kept.closed();
  assert.deepEqual(kept.get(), record({ sessionId: "s2", turnInProgress: true, cleanShutdown: true, lastActive: now }));
});

test("the file wins over workspaceState, which may not have been saved before a crash", (t) => {
  const store = memento();
  const file = tempFile(t);
  new SessionRecord(store, file, () => NOW).opened("s1", "/w");
  store.values.set(RECORD_KEY, record({ sessionId: "stale" }));
  assert.equal(new SessionRecord(store, file).get().sessionId, "s1");
  // Without a storage folder, workspaceState is the record.
  assert.equal(new SessionRecord(store).get().sessionId, "stale");
});

test("a turn change without a session does not invent a record, and junk is ignored", () => {
  const store = memento();
  const kept = new SessionRecord(store);
  kept.turnStarted();
  assert.equal(kept.get(), undefined);
  store.values.set(RECORD_KEY, { sessionId: 3, folder: "/w" });
  assert.equal(kept.get(), undefined);
});

// ---- The recovery decision -------------------------------------------------

const options = (fields = {}) => ({ now: NOW + HOUR, enabled: true, folders: ["/w"], ...fields });

test("an exit without a clean shutdown recovers; a clean one does not", () => {
  assert.deepEqual(recoveryFor(record(), options()), { record: record(), interrupted: false, loaded: false });
  assert.equal(recoveryFor(record({ cleanShutdown: true }), options()), undefined);
  assert.equal(recoveryFor(undefined, options()), undefined);
});

test("a turn still running recovers even after a clean shutdown, as interrupted", () => {
  const recovery = recoveryFor(record({ cleanShutdown: true, turnInProgress: true }), options());
  assert.equal(recovery.interrupted, true);
});

test("a record older than a day, a closed folder or the setting off does not recover", () => {
  assert.equal(recoveryFor(record(), options({ now: NOW + STALE_AFTER_MS + 1 })), undefined);
  assert.ok(recoveryFor(record(), options({ now: NOW + STALE_AFTER_MS - 1 })));
  assert.equal(recoveryFor(record(), options({ folders: ["/other"] })), undefined);
  assert.equal(recoveryFor(record({ turnInProgress: true }), options({ enabled: false })), undefined);
});

// ---- Restart backoff -------------------------------------------------------

test("a dead crumb is restarted after growing waits, at most three times", async () => {
  const budget = new RestartBudget();
  const waits = [];
  let runs = 0;
  const outcome = await restartWithBackoff(
    budget,
    async () => {
      runs++;
      throw new Error("still down");
    },
    { wait: async (ms) => waits.push(ms), wanted: () => true },
  );
  assert.equal(outcome, "gaveUp");
  assert.equal(runs, 3);
  assert.deepEqual(waits, RESTART_DELAYS_MS);
  assert.ok(RESTART_DELAYS_MS[0] < RESTART_DELAYS_MS[1] && RESTART_DELAYS_MS[1] < RESTART_DELAYS_MS[2]);
  // The tries are shared until a turn succeeds.
  assert.equal(await restartWithBackoff(budget, async () => {}, { wait: async () => {}, wanted: () => true }), "gaveUp");
  budget.reset();
  assert.equal(budget.next(), RESTART_DELAYS_MS[0]);
});

test("a restart that succeeds stops, and one no longer wanted is dropped", async () => {
  let runs = 0;
  const failures = [];
  const outcome = await restartWithBackoff(
    new RestartBudget(),
    async () => {
      if (++runs === 1) {
        throw new Error("not yet");
      }
    },
    { wait: async () => {}, wanted: () => true, failed: (error, attempt) => failures.push([error.message, attempt]) },
  );
  assert.equal(outcome, "restored");
  assert.equal(runs, 2);
  assert.deepEqual(failures, [["not yet", 1]]);

  let ran = false;
  const dropped = await restartWithBackoff(new RestartBudget(), async () => (ran = true), {
    wait: async () => {},
    wanted: () => false,
  });
  assert.equal(dropped, "dropped");
  assert.equal(ran, false);
});

// ---- The first message after a crash ---------------------------------------

test("the first message reopens the recorded session before it is sent", () => {
  const pending = { record: record(), interrupted: false, loaded: false };
  assert.deepEqual(routeMessage("fix the test", pending), { load: record(), text: "fix the test" });
  // No recovery: the message goes where it would anyway.
  assert.deepEqual(routeMessage("fix the test", undefined), { text: "fix the test" });
  // Already reopened: just send it.
  assert.deepEqual(routeMessage("continue", { ...pending, loaded: true }), { load: undefined, text: "continue" });
});

test("a bare continue after an interrupted turn becomes the continue prompt", () => {
  const pending = { record: record({ turnInProgress: true }), interrupted: true, loaded: false };
  for (const text of ["continue", " Continue. ", "resume", "RESUME!", "go on"]) {
    assert.ok(isContinue(text), text);
    assert.equal(routeMessage(text, pending).text, CONTINUE_PROMPT);
  }
  assert.equal(routeMessage("continue with the docs", pending).text, "continue with the docs");
  assert.equal(routeMessage("continue", { ...pending, interrupted: false }).text, "continue");
  assert.match(CONTINUE_PROMPT, /interrupted/);
  assert.match(CONTINUE_PROMPT, /git status/);
  assert.match(CONTINUE_PROMPT, /git diff/);
});

// ---- A session the previous crumb acp still holds ----------------------------

/** An error as `AgentConnection` rejects with it. */
function agentError(message, code) {
  return Object.assign(new Error(message), { code });
}

/** A clock that only moves when the retry loop waits. */
function fakeClock() {
  const clock = { now: NOW, waits: [] };
  clock.wait = async (ms) => {
    clock.waits.push(ms);
    clock.now += ms;
  };
  return clock;
}

const BUSY = "session is open in another Crumb process (pid 4242)";

test("a busy session is recognised by its code or its message", () => {
  assert.equal(SESSION_BUSY, -32011);
  assert.ok(isSessionBusy(agentError("anything", SESSION_BUSY)));
  assert.ok(isSessionBusy(agentError(BUSY, -32603)));
  assert.ok(!isSessionBusy(agentError("unknown session", -32603)));
  assert.ok(!isSessionBusy(undefined));
  assert.match(BUSY_WAITING_TEXT, /previous Crumb/);
});

test("loading waits for the previous crumb acp to let go, then opens the session", async () => {
  const clock = fakeClock();
  let calls = 0;
  let waiting = 0;
  const opened = await retryWhileBusy(
    async () => {
      calls++;
      if (calls < 3) {
        throw agentError(BUSY, SESSION_BUSY);
      }
      return "setup";
    },
    { wait: clock.wait, now: () => clock.now, waiting: () => waiting++ },
  );
  assert.equal(opened, "setup");
  assert.equal(calls, 3);
  assert.equal(waiting, 1, "the waiting notice shows once");
  assert.deepEqual(clock.waits, [1000, 2000]);
});

test("loading gives up after about 15 seconds and throws the busy error", async () => {
  const clock = fakeClock();
  let calls = 0;
  await assert.rejects(
    retryWhileBusy(
      async () => {
        calls++;
        throw agentError(BUSY, SESSION_BUSY);
      },
      { wait: clock.wait, now: () => clock.now },
    ),
    (error) => error.code === SESSION_BUSY,
  );
  assert.equal(
    clock.waits.reduce((sum, ms) => sum + ms, 0),
    BUSY_RETRY_MS,
  );
  assert.ok(calls > 2);
});

test("other errors are not retried", async () => {
  const clock = fakeClock();
  let calls = 0;
  await assert.rejects(
    retryWhileBusy(
      async () => {
        calls++;
        throw agentError("unknown session", -32603);
      },
      { wait: clock.wait, now: () => clock.now },
    ),
    /unknown session/,
  );
  assert.equal(calls, 1);
  assert.deepEqual(clock.waits, []);
});

// ---- The banner ------------------------------------------------------------

test("the banner offers Continue, New chat and dismiss, and sends nothing by itself", () => {
  const posted = [];
  const node = bannerNode(document, { text: "Recovered your session after an unexpected exit.", interrupted: true }, (m) =>
    posted.push(m),
  );
  assert.equal(node.className, "recovered");
  assert.equal(node.find("recovered-text").textContent, "Recovered your session after an unexpected exit.");
  assert.deepEqual(posted, []);
  const buttons = node.children.filter((child) => child.tagName === "BUTTON");
  assert.deepEqual(
    buttons.map((button) => button.textContent),
    ["Continue", "New chat", "×"],
  );
  for (const button of buttons) {
    button.dispatch("click");
  }
  assert.deepEqual(
    posted.map((m) => m.action),
    ["continue", "new", "dismiss"],
  );
});
