import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { GET as diff } from "@/app/api/code/[id]/diff/route";
import { GET as patchFile, POST as zipFile } from "@/app/api/code/[id]/download/route";
import { GET as follow } from "@/app/api/code/[id]/events/route";
import { POST as say } from "@/app/api/code/[id]/messages/route";
import { POST as pull } from "@/app/api/code/[id]/pull/route";
import { GET as open, DELETE as remove, PATCH as rename } from "@/app/api/code/[id]/route";
import { POST as halt } from "@/app/api/code/[id]/stop/route";
import { PUT as link, GET as repos, DELETE as unlink } from "@/app/api/code/github/route";
import { POST as begin, GET as list } from "@/app/api/code/route";
import { POST as sweep } from "@/app/api/cron/sandboxes/route";
import { POST as gateway } from "@/app/api/crumb/v1/chat/completions/route";
import { type AgentEvent, applyEvent, type Part, partsToText } from "@/lib/agent/events";
import { parseNumbers, parseRaw } from "@/lib/code/changes";
import { type Progress, readEvents, settleParts } from "@/lib/code/crumb-events";
import { checkBranch, parseRepo } from "@/lib/code/github";
import { addTurn, createSession, type SessionView, type TurnView } from "@/lib/code/sessions";
import { codeTurn } from "@/lib/code/turn";
import { eraseUser } from "@/lib/server/account";
import { startMock } from "./mock-pollinations.mjs";
import { GITHUB_TOKEN } from "./mock-sandbox.mjs";
import { signIn, useMock, useSandboxes, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
/** Serves the gateway to the Crumb in the sandbox, as the app does. */
const app = createServer(async (request, response) => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const answer = await gateway(
    new Request(`http://app${request.url}`, {
      method: "POST",
      headers: { authorization: request.headers.authorization ?? "" },
      body: Buffer.concat(chunks),
    }),
  );
  response.writeHead(answer.status, Object.fromEntries(answer.headers));
  Readable.fromWeb(answer.body as any).pipe(response);
});
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
});
afterAll(async () => {
  app.close();
  await mock.close();
});

const logged: string[] = [];
beforeEach(async () => {
  useMock(mock.url);
  useSandboxes(mock.url);
  world.env.CRON_SECRET = "cron";
  world.env.APP_URL = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  mock.sandboxes.full = 0;
  mock.sandboxes.breakOn = "";
  mock.sandboxes.commands.length = 0;
  logged.length = 0;
  for (const kind of ["log", "error", "warn"] as const) {
    vi.spyOn(console, kind).mockImplementation((...all) => void logged.push(all.map(String).join(" ")));
  }
  await signIn("u1");
  await signIn("u2");
});
afterEach(async () => {
  // Turns nobody waited for end here, not in the next test.
  world.sql.exec("DELETE FROM code_sessions");
  await Promise.all(world.waiting);
  vi.restoreAllMocks();
});

type Handler = (request: Request, context: { params: Promise<any> }) => Promise<Response>;
const call = (handler: Handler, body?: unknown, id = "", user = "u1") =>
  handler(
    new Request("https://chat.test/api/code", {
      method: "POST",
      headers: { cookie: `elixpo_session=token-${user}` },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
async function data<T = any>(answer: Response | Promise<Response>): Promise<T> {
  const response = await answer;
  const body = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(body)}`);
  return body as T;
}
const problem = async (answer: Response | Promise<Response>) => {
  const response = await answer;
  return [response.status, ((await response.json()) as any).error.code];
};
const read = (id: string, turn: string, user = "u1") =>
  follow(
    new Request(`https://chat.test/api/code/${id}/events?turn=${turn}`, {
      headers: { cookie: `elixpo_session=token-${user}` },
    }),
    { params: Promise.resolve({ id }) },
  );
/** A session whose first turn is not started, to follow it by hand. */
async function waiting(request: string) {
  const choice = { pack: "balanced" as const, model: "" };
  const id = await createSession({ userId: "u1", request, source: "github", repo: "elixpo/demo", choice });
  return { id, turn: await addTurn({ id, user_id: "u1" }, request, choice) };
}
const eventsOf = async (response: Response) =>
  (await response.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentEvent);
const view = (id: string) =>
  data<{ session: SessionView; turns: TurnView[] }>(
    open(new Request("https://chat.test/", { headers: { cookie: "elixpo_session=token-u1" } }), {
      params: Promise.resolve({ id }),
    }),
  );
const fold = (events: AgentEvent[]) => events.reduce<Part[]>(applyEvent, []);

async function session(text: string, body: Record<string, unknown> = { repo: "elixpo/demo" }) {
  const { id, turn } = await data<{ id: string; turn: string }>(call(begin, { text, ...body }));
  const events = await eventsOf(await read(id, turn));
  return { id, turn, events, ...(await view(id)) };
}
const again = async (id: string, text: string, body = {}) => {
  const { turn } = await data<{ turn: string }>(call(say, { text, ...body }, id));
  return { turn, events: await eventsOf(await read(id, turn)), ...(await view(id)) };
};
const alive = () => [...mock.sandboxes.machines.values()].filter((machine: any) => machine.state === "running").length;
const everything = () =>
  JSON.stringify(
    ["code_sessions", "code_turns", "gateway_tokens", "github_accounts", "sandboxes", "usage_ledger"].map((table) =>
      world.sql.prepare(`SELECT * FROM ${table}`).all(),
    ),
  );

test("a public repository is changed, shown and billed", async () => {
  const { id, events, session: now, turns } = await session("greet people by name");
  expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "completed" });
  expect(now).toMatchObject({ status: "waiting", repo: "elixpo/demo", branch: "main", private: false });
  expect(now.files).toEqual([
    { path: "README.md", status: "changed", added: 3, removed: 1 },
    { path: "old.txt", status: "deleted", added: 0, removed: 1 },
    { path: "src/greet.js", status: "added", added: 4, removed: 0 },
  ]);
  const text = partsToText(turns[0].parts);
  expect(text).toContain("The project now greets people by name.");
  expect(text).not.toContain("A first draft");
  expect(fold(events)).toEqual(turns[0].parts);
  const tools = turns[0].parts.filter((part) => part.type === "tool");
  expect(tools.map((tool) => [tool.name, tool.state])).toEqual([
    ["list_directory", "done"],
    ["edit_file", "done"],
    ["write_file", "done"],
    ["run_shell", "done"],
    ["read_file", "failed"],
  ]);
  expect(tools[1].output).toMatch(/^README\.md {2}\+\d+ -0$/);

  const { patch } = await data(call(diff, undefined, id));
  expect(patch).toContain("+# Demo greeter");
  expect(patch).not.toContain(".crumb");
  const kinds = world.sql.prepare("SELECT kind, credits FROM usage_ledger WHERE run_id = ?").all(turns[0].id) as any[];
  expect(new Set(kinds.map((row) => row.kind))).toEqual(new Set(["text", "sandbox"]));
  expect(turns[0].credits).toBe(kinds.reduce((sum, row) => sum + row.credits, 0));

  const made = mock.sandboxes.made.at(-1);
  expect(made).toMatchObject({ autoPause: true, network: { allowPublicTraffic: false, denyOut: ["0.0.0.0/0"] } });
  expect(made.network.allow ?? made.network.allowOut).toContain("github.com");
  // It stays awake only for the time already paid.
  expect(made.timeouts.at(-1)).toBeLessThanOrEqual(600);
});

test("a follow-up goes on in the same place", async () => {
  const { id } = await session("greet people");
  const made = mock.sandboxes.made.length;
  const next = await again(id, "add a test");
  expect(mock.sandboxes.made.length).toBe(made);
  expect(partsToText(next.turns[1].parts)).toContain("Picking up where we left off.");
  expect(next.session.files.map((file) => file.path)).toContain("test/greet.test.js");
});

test("an empty project and a zip file work without GitHub", async () => {
  const empty = await session("make a greeter", {});
  expect(empty.session).toMatchObject({ source: "empty", branch: null });
  expect(empty.session.files.map((file) => file.path)).toEqual(["README.md", "src/greet.js"]);
  world.sql.prepare("DELETE FROM code_sessions").run();

  const answer = await call(zipFile, {}, empty.id);
  expect(answer.status).toBe(404);
});

test("a project comes in and goes out as a zip", async () => {
  const first = await session("make a greeter", {});
  const out = await call(zipFile, {}, first.id);
  expect(out.headers.get("content-disposition")).toContain(".zip");
  const bytes = await out.arrayBuffer();
  const form = new FormData();
  form.set("file", new File([bytes], "project.zip"));
  form.set("text", "greet people");
  const { id, turn } = await data(call(begin, form));
  await eventsOf(await read(id, turn));
  const { session: now } = await view(id);
  expect(now.source).toBe("zip");
  expect(now.files.map((file) => [file.path, file.status])).toEqual([["README.md", "changed"]]);

  form.set("file", new File(["not a zip"], "project.zip"));
  expect(await problem(call(begin, form))).toEqual([415, "bad_file"]);
  form.set("file", new File(["PK\x03\x04 broken"], "project.zip"));
  const broken = await data(call(begin, form));
  const events = await eventsOf(await read(broken.id, broken.turn));
  expect(events.find((event) => event.type === "failed")).toMatchObject({ code: "setup_failed" });
  expect(mock.sandboxes.killed).toContain(mock.sandboxes.made.at(-1).id);
  expect((await view(broken.id)).session.status).toBe("ended");
});

test("another person cannot reach a session, its files or its changes", async () => {
  const { id, turn } = await session("greet people");
  const handlers: [Handler, unknown?][] = [
    [open],
    [diff],
    [patchFile],
    [zipFile, {}],
    [say, { text: "hi" }],
    [halt],
    [pull, { title: "x" }],
    [rename, { title: "x" }],
    [remove],
  ];
  for (const [handler, body] of handlers) {
    expect(await problem(call(handler, body, id, "u2"))).toEqual([404, "not_found"]);
  }
  expect(await problem(read(id, turn, "u2"))).toEqual([404, "not_found"]);
  expect((await data(call(list, undefined, "", "u2"))).sessions).toEqual([]);
  // Nor by naming the turn through a session of their own.
  const other = await data(call(begin, { text: "mine" }, "", "u2"));
  expect(await problem(read(other.id, turn, "u2"))).toEqual([404, "not_found"]);
  expect((await list(new Request("https://chat.test"), { params: Promise.resolve({}) })).status).toBe(401);
});

test("reading that breaks off goes on with no event lost or repeated", async () => {
  const { id, turn } = await waiting("greet people");
  let parts: Part[] = [];
  const seen: AgentEvent["type"][] = [];
  let rounds = 0;
  for (let ended = false; !ended && rounds < 60; rounds++) {
    // Each round is a new reader that leaves after a few events, as a closed page or a new Worker does.
    const controller = new AbortController();
    let count = 0;
    await codeTurn(
      turn,
      (event) => {
        if (controller.signal.aborted) return;
        parts = applyEvent(parts, event);
        if (event.type === "result") ended = true;
        if (event.type === "resumed" || event.type === "usage" || event.type === "progress") return;
        seen.push(event.type);
        if (++count > 3) controller.abort();
      },
      { signal: controller.signal, looks: 20 },
    );
  }
  expect(rounds).toBeGreaterThan(1);
  const { turns } = await view(id);
  expect(parts).toEqual(turns[0].parts);
  const whole = await session("greet people");
  const plain = (all: Part[]) => all.map((part) => (part.type === "tool" ? { ...part, id: "" } : part));
  expect(plain(parts)).toEqual(plain(whole.turns[0].parts));
  // It ran once, however many read it.
  expect(mock.sandboxes.commands.filter((c: any) => c.command.includes("nohup setsid")).length).toBe(2);
}, 30_000);

test("two pages can follow the same turn", async () => {
  const { id, turn } = await data(call(begin, { text: "greet people", repo: "elixpo/demo" }));
  const [one, two] = await Promise.all([read(id, turn), read(id, turn)].map(async (r) => eventsOf(await r)));
  expect(fold(one)).toEqual(fold(two));
  expect(one.at(-1)?.type).toBe("result");
  expect(two.at(-1)?.type).toBe("result");
}, 20_000);

test("closing the page does not stop a turn, and any page can join it", async () => {
  const { id, turn } = await data(call(begin, { text: "greet people", repo: "elixpo/demo" }));
  const reader = (await read(id, turn)).body!.getReader();
  await reader.read();
  await reader.cancel();
  await vi.waitFor(async () => expect((await view(id)).session.status).toBe("working"), { timeout: 10_000 });
  const parts = fold(await eventsOf(await read(id, turn)));
  expect(parts).toEqual((await view(id)).turns[0].parts);
  expect(await problem(read(id, turn))).toEqual([410, "ended"]);
}, 20_000);

test("deleting a session while it starts leaves no sandbox", async () => {
  const { id } = await data(call(begin, { text: "a slow job", repo: "elixpo/demo" }));
  await vi.waitFor(() => expect(world.sql.prepare("SELECT remote_id FROM sandboxes").get()).toBeTruthy());
  expect((await call(remove, undefined, id)).status).toBe(204);
  await Promise.all(world.waiting);
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM sandboxes").get()).toEqual({ n: 0 });
  expect(mock.sandboxes.machines.has(mock.sandboxes.made.at(-1).id)).toBe(false);
}, 20_000);

test("stop ends Crumb and what it runs", async () => {
  const { id, turn } = await data(call(begin, { text: "a slow job", repo: "elixpo/demo" }));
  const reading = read(id, turn).then(eventsOf);
  await vi.waitFor(async () => expect((await view(id)).session.status).toBe("working"), { timeout: 10_000 });
  expect(await problem(call(say, { text: "more" }, id))).toEqual([409, "too_many_working"]);
  expect((await call(halt, undefined, id)).status).toBe(202);
  const events = await reading;
  await Promise.all(world.waiting);
  expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "cancelled" });
  const { turns, session: now } = await view(id);
  expect(turns[0].parts.some((part) => part.type === "tool" && part.state === "running")).toBe(false);
  expect(now.status).toBe("waiting");
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM gateway_tokens WHERE revoked_at IS NULL").get()).toEqual({
    n: 0,
  });
}, 30_000);

test("a turn nobody follows is ended by the sweep once its time is up", async () => {
  const { id, turn } = await waiting("a slow job");
  await codeTurn(turn, () => {}, { looks: 2, wait: 0 });
  world.sql.prepare("UPDATE code_turns SET deadline = 1, followed_at = 1, claimed_at = 1, created_at = 1").run();
  const run = () =>
    sweep(new Request("https://chat.test", { method: "POST", headers: { authorization: "Bearer cron" } }));
  expect(await data(run())).toMatchObject({ turns: 1 });
  const { turns } = await view(id);
  expect(turns[0]).toMatchObject({ done: true, finish: "limit", code: "time_limit" });
  expect((await sweep(new Request("https://chat.test", { method: "POST" }))).status).toBe(401);
}, 30_000);

test("the credit limit of one request ends it with a reason", async () => {
  const { id, turn } = await waiting("greet people");
  world.sql.exec(
    "CREATE TRIGGER tight AFTER INSERT ON gateway_tokens BEGIN UPDATE gateway_tokens SET max_credits = 0; END",
  );
  await eventsOf(await read(id, turn));
  expect((await view(id)).turns[0]).toMatchObject({ finish: "limit", code: "credit_limit" });
});

test("no sandbox is left running after a failure, wherever it happens", async () => {
  // Each names a step by a piece of its command. The first ones happen before there is anything to keep.
  for (const [step, keeps] of [
    ["git clone", false],
    ["sha256sum", true],
    ["nohup setsid", true],
    ["write-tree", true],
  ] as const) {
    world.sql.prepare("DELETE FROM code_sessions").run();
    mock.sandboxes.breakOn = step;
    const { events, turns } = await session("greet people");
    expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "failed" });
    expect(turns[0].error).toBeTruthy();
    const machine = mock.sandboxes.made.at(-1);
    if (keeps) expect(machine.timeouts.at(-1) <= 600 || machine.state === "paused").toBe(true);
    else expect(mock.sandboxes.killed).toContain(machine.id);
    const row = world.sql.prepare("SELECT * FROM sandboxes WHERE remote_id = ?").get(machine.id) as any;
    if (keeps) expect(row.lease_until).toBeLessThanOrEqual(row.paid_until);
    else expect(row).toBeUndefined();
  }
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM gateway_tokens WHERE revoked_at IS NULL").get()).toEqual({
    n: 0,
  });
}, 60_000);

test("a sandbox that vanishes ends the session but keeps its changes", async () => {
  const { id } = await session("greet people");
  const { remote_id } = world.sql.prepare("SELECT remote_id FROM sandboxes").get() as any;
  mock.sandboxes.machines.delete(remote_id);
  const before = alive();
  const next = await again(id, "and now this");
  expect(next.turns[1]).toMatchObject({ finish: "failed", code: "session_ended" });
  expect(next.session.status).toBe("ended");
  expect(next.session.files.length).toBe(3);
  expect(alive()).toBe(before);
  expect(await (await call(patchFile, undefined, id)).text()).toContain("+# Demo greeter");
  expect(await problem(call(say, { text: "more" }, id))).toEqual([410, "session_ended"]);
});

test("Crumb's own failure is told without the key it held", async () => {
  const { turns } = await session("crash please");
  expect(turns[0]).toMatchObject({ finish: "failed", code: "crumb_failed" });
  expect(turns[0].error).toContain("[key removed]");
  const { envs } = mock.sandboxes.commands.find((c: any) => c.envs?.CRUMB_EXEC_API_KEY) as any;
  expect(everything()).not.toContain(envs.CRUMB_EXEC_API_KEY);
});

test("keys that the agent prints are taken out", async () => {
  const { events, id } = await session("print the token");
  const { envs } = mock.sandboxes.commands.find((c: any) => c.envs?.CRUMB_EXEC_API_KEY) as any;
  for (const text of [JSON.stringify(events), JSON.stringify(await view(id)), everything(), logged.join("\n")]) {
    expect(text).not.toContain(envs.CRUMB_EXEC_API_KEY);
    expect(text).not.toContain("github_pat_");
  }
  expect(JSON.stringify(events)).toContain("[key removed]");
});

test("a private repository and a pull request never show the GitHub token to the sandbox", async () => {
  expect(await problem(call(link, { token: "hunter2" }))).toEqual([400, "bad_token"]);
  expect(await problem(call(link, { token: "github_pat_11WRONGWRONGWRONGWRONG" }))).toEqual([400, "bad_token"]);
  expect(await data(call(link, { token: GITHUB_TOKEN }))).toEqual({ login: "octo" });
  const listed = await data(
    repos(new Request("https://chat.test/?repos", { headers: { cookie: "elixpo_session=token-u1" } }), {
      params: Promise.resolve({}),
    }),
  );
  expect(listed.repos.map((repo: any) => repo.name)).toEqual(["elixpo/demo", "elixpo/secret"]);

  const { id, events, session: now } = await session("greet people", { repo: "https://github.com/elixpo/secret" });
  expect(now).toMatchObject({ private: true, branch: "main", status: "waiting" });
  const first = await data(call(pull, { title: "Greet people", description: "By name." }, id));
  expect(first).toMatchObject({ url: "https://github.com/elixpo/secret/pull/1" });
  expect(first.branch).toMatch(/^crumb\/greet-people-/);
  const { trees, commits, refs, pulls } = mock.github;
  expect(trees[0].tree.map((entry: any) => [entry.path, entry.sha === null])).toEqual([
    ["README.md", false],
    ["old.txt", true],
    ["src/greet.js", false],
  ]);
  expect(commits[0].parents).toEqual([mock.sandboxes.demo.sha]);
  expect(pulls[0]).toMatchObject({ head: first.branch, base: "main", title: "Greet people" });

  // The same changes are not sent twice, and later ones go on top.
  await data(call(pull, { title: "Greet people" }, id));
  expect(commits).toHaveLength(1);
  await again(id, "add a test");
  expect((await data(call(pull, { title: "Add a test" }, id))).url).toBe(first.url);
  expect(commits[1].parents).toEqual([expect.any(String)]);
  expect(commits[1].parents).not.toEqual(commits[0].parents);
  expect(pulls).toHaveLength(1);
  expect(refs.size).toBe(1);

  const places = [everything(), JSON.stringify(events), JSON.stringify(await view(id)), logged.join("\n")];
  for (const text of [...places, JSON.stringify(mock.sandboxes.commands)]) expect(text).not.toContain(GITHUB_TOKEN);
  const { execFileSync } = await import("node:child_process");
  const found = execFileSync("sh", ["-c", `grep -rl ${GITHUB_TOKEN} "${mock.sandboxes.root}" || true`]).toString();
  expect(found).toBe("");
  expect((await call(unlink)).status).toBe(204);
  expect(await problem(call(pull, { title: "x" }, id))).toEqual([400, "github_needed"]);
}, 30_000);

test("the plan sets how many sessions work and are kept, and which models", async () => {
  expect(await problem(call(begin, { text: "x", model: "anthropic/claude-opus-5.6" }))).toEqual([
    402,
    "upgrade_required",
  ]);
  expect(await problem(call(begin, { text: "x", model: "nobody/none" }))).toEqual([400, "bad_model"]);
  expect(await problem(call(begin, { text: "" }))).toEqual([400, "bad_request"]);
  const { id } = await data(call(begin, { text: "one" }));
  expect(await problem(call(begin, { text: "two" }))).toEqual([409, "too_many_working"]);
  world.sql.prepare("UPDATE code_turns SET state = 'done'").run();
  for (const text of ["two", "three"]) {
    await data(call(begin, { text }));
    world.sql.prepare("UPDATE code_turns SET state = 'done'").run();
  }
  expect(await problem(call(begin, { text: "four" }))).toEqual([409, "too_many_kept"]);
  expect((await call(remove, undefined, id)).status).toBe(204);
  await data(call(begin, { text: "four" }));
  world.env.SANDBOXES = "";
  expect(await problem(call(begin, { text: "x" }))).toEqual([503, "not_configured"]);
});

test("erasing an account ends its sandboxes and removes every row", async () => {
  await session("greet people");
  const machine = mock.sandboxes.made.at(-1);
  await call(link, { token: GITHUB_TOKEN });
  await eraseUser("u1");
  expect(mock.sandboxes.killed).toContain(machine.id);
  expect(JSON.parse(everything()).flat()).toEqual([]);
});

test("events are read the same whatever the pieces, and junk is skipped", () => {
  const lines = [
    { type: "started" },
    "not json",
    { type: "tool_started", name: "run_shell", detail: "\u001b[31mls\u001b[0m" },
    { type: "tool_started", name: "run_shell", detail: "pwd" },
    { type: "tool_finished", name: "run_shell", success: true },
    { type: "tool_finished", name: "nobody", success: true },
    { type: "text", text: "Héllo " },
    { type: "text", text: "wörld <img onerror=x>" },
    { type: "asset", asset: { id: "stolen" } },
    { type: "result", session_id: "../../etc", finish_reason: "stop" },
    null,
    42,
  ].map((line) => `${typeof line === "string" ? line : JSON.stringify(line)}\n`);
  const bytes = new TextEncoder().encode(lines.join(""));
  const none: Progress = { parts: [], readTo: 0, outcome: {} };
  const whole = readEvents(none, bytes).progress;
  for (const size of [1, 7, 64, 200]) {
    let progress = none;
    for (let at = size; ; at += size) {
      progress = readEvents(progress, bytes.subarray(progress.readTo, Math.min(at, bytes.length))).progress;
      if (at >= bytes.length) break;
    }
    expect(progress).toEqual(whole);
  }
  expect(whole.readTo).toBe(bytes.length);
  expect(whole.outcome.session).toBeUndefined();
  expect(whole.parts).toMatchObject([
    { type: "tool", detail: "ls", state: "done" },
    { type: "tool", detail: "pwd", state: "running" },
    { type: "text", text: "Héllo wörld <img onerror=x>" },
  ]);
  expect(settleParts(whole.parts)[1]).toMatchObject({ state: "failed" });
  const long = new Uint8Array(450_000).fill(65);
  expect(readEvents(none, long).progress.readTo).toBe(450_000);
});

test("repository and branch names are checked before they reach a command", () => {
  expect(parseRepo("https://github.com/elixpo/demo.git")).toEqual({ repo: "elixpo/demo", branch: null });
  expect(parseRepo("github.com/elixpo/demo/tree/fix/one?tab=x")).toEqual({ repo: "elixpo/demo", branch: "fix/one" });
  for (const bad of ["", "demo", "https://evil.example/a/b", "a/..", "a/$(id)", "elixpo/demo/tree/-x"]) {
    expect(() => parseRepo(bad)).toThrow();
  }
  for (const bad of ["-f", "a..b", "a b", "a~1", "x.lock", "/a", "a/", "@"]) expect(() => checkBranch(bad)).toThrow();
});

test("Git's lists are read by path, spaces and all", () => {
  expect(parseRaw(":100644 000000 aa bb D\0a b.txt\0:000000 100755 aa cc A\0ü\0")).toEqual([
    { path: "a b.txt", status: "D", mode: "000000", blob: "bb" },
    { path: "ü", status: "A", mode: "100755", blob: "cc" },
  ]);
  expect([...parseNumbers("1\t2\ta b.txt\0-\t-\tpic.png\0")]).toEqual([
    ["a b.txt", [1, 2]],
    ["pic.png", [null, null]],
  ]);
});
