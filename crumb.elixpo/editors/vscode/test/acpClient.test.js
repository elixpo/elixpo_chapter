const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { AgentConnection, PROTOCOL_VERSION } = require("../out/acpClient");

// `AgentConnection` runs `<command> acp`, so Node plus a script named `acp`
// in the working folder is a scripted agent.
const AGENT = `
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
let asked;
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    process.stdout.write("not json\\n");
    send({
      id: message.id,
      result: {
        protocolVersion: Number(process.env.TEST_ACP_VERSION || 1),
        agentCapabilities: { _meta: { echo: message.params.clientCapabilities._meta } },
      },
    });
  } else if (message.method === "session/new") {
    send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "plan" } } });
    send({ method: "_crumb/ping", params: { n: 1 } });
    send({ id: message.id, result: { sessionId: "s1" } });
  } else if (message.method === "session/prompt") {
    asked = message.id;
    send({ id: "p1", method: "session/request_permission", params: { sessionId: "s1", options: [] } });
  } else if (message.id === "p1") {
    send({ id: asked, result: { stopReason: message.result.outcome.optionId || message.result.outcome.outcome } });
  } else if (message.method === "session/close") {
    send({ id: message.id, error: { code: -32000, message: "no such session" } });
  } else if (message.method === "session/list") {
    process.exit(3);
  }
});
`;

function agent(t, answer, extra = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "crumb-acp-"));
  fs.writeFileSync(path.join(cwd, "acp"), AGENT);
  const seen = { updates: [], notes: [], log: [], exited: [] };
  const connection = new AgentConnection(process.execPath, cwd, {
    update: (sessionId, update) => seen.updates.push([sessionId, update.sessionUpdate]),
    requestPermission: async () => answer(),
    log: (line) => seen.log.push(line),
    exited: (reason) => seen.exited.push(reason),
    extensionNotification: (method, params) => seen.notes.push([method, params]),
    ...extra,
  });
  t.after(() => {
    connection.dispose();
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { connection, seen };
}

test("routes responses, notifications, errors and the exit", async (t) => {
  const { connection, seen } = agent(t, () => "allow");
  assert.equal((await connection.initialize("0.0.0")).protocolVersion, PROTOCOL_VERSION);
  assert.equal(connection.canLoadSessions, false);
  assert.deepEqual(seen.log, ["ignored a line that is not JSON: not json"]);
  assert.equal((await connection.newSession(".")).sessionId, "s1");
  assert.deepEqual(seen.updates, [["s1", "plan"]]);
  assert.deepEqual(seen.notes, [["_crumb/ping", { n: 1 }]]);
  assert.equal(await connection.prompt("s1", []), "allow");
  await assert.rejects(connection.closeSession("s1"), { message: "no such session", code: -32000 });
  await assert.rejects(connection.listSessions("."), /exited with code 3/);
  assert.equal(connection.isClosed, true);
  assert.equal(seen.exited.length, 1);
  await assert.rejects(connection.newSession("."), /not running/);
});

test("a permission handler that fails cancels the request", async (t) => {
  const { connection } = agent(t, () => {
    throw new Error("view gone");
  });
  await connection.initialize("0.0.0");
  assert.equal(await connection.prompt("s1", []), "cancelled");
});

test("refuses another protocol version", async (t) => {
  process.env.TEST_ACP_VERSION = "2";
  t.after(() => delete process.env.TEST_ACP_VERSION);
  const { connection } = agent(t, () => undefined);
  await assert.rejects(connection.initialize("0.0.0"), /ACP version 2/);
});

test("only calls extension methods that start with an underscore", async (t) => {
  const { connection } = agent(t, () => undefined);
  await assert.rejects(connection.extensionRequest("session/prompt", {}), /not an extension method/);
});

test("reports a crumb that is not installed", async () => {
  let connection;
  const reason = await new Promise((exited) => {
    connection = new AgentConnection(path.join(os.tmpdir(), "no-such-crumb"), os.tmpdir(), {
      log: () => undefined,
      exited,
    });
  });
  assert.equal(connection.notFound, true);
  assert.match(reason, /Crumb was not found/);
});

test("a suggested next prompt is one short line from _meta", () => {
  const { nextPromptOf, NEXT_PROMPT } = require("../out/acpClient");
  assert.equal(NEXT_PROMPT, "com.elixpo.crumb/nextPrompt");
  assert.equal(nextPromptOf({ [NEXT_PROMPT]: "  run the tests\nand more" }), "run the tests");
  assert.equal(nextPromptOf({ [NEXT_PROMPT]: "   " }), undefined);
  assert.equal(nextPromptOf({ [NEXT_PROMPT]: 3 }), undefined);
  assert.equal(nextPromptOf(undefined), undefined);
  assert.equal(nextPromptOf({ [NEXT_PROMPT]: "x".repeat(500) }).length, 200);
});

test("opts in to agent-started turns only when the client shows them", async (t) => {
  const plain = agent(t, () => undefined);
  const sent = await plain.connection.initialize("0.0.0");
  assert.deepEqual(sent.agentCapabilities._meta.echo, {});
  const opted = agent(t, () => undefined, { agentTurns: true, retries: true, ask: async () => ({}) });
  const echoed = (await opted.connection.initialize("0.0.0")).agentCapabilities._meta.echo;
  assert.deepEqual(echoed, {
    "com.elixpo.crumb/ask": true,
    "com.elixpo.crumb/delegation": true,
    "com.elixpo.crumb/retry": true,
  });
});
