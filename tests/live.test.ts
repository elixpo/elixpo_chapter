import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { POST as approve } from "@/app/api/approvals/[id]/route";
import { POST as ask } from "@/app/api/chat/route";
import { GET as open, DELETE as remove } from "@/app/api/chats/[id]/route";
import { GET as list } from "@/app/api/chats/route";
import { GET as events } from "@/app/api/runs/[id]/events/route";
import { POST as start } from "@/app/api/runs/[id]/start/route";
import { POST as stop } from "@/app/api/runs/[id]/stop/route";
import { type AgentEvent, applyEvent, type Part } from "@/lib/agent/events";
import { getMessageViews } from "@/lib/chat/db";
import { LiveTurn } from "@/lib/chat/live";
import { closeLost } from "@/lib/chat/lost";
import { startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 2 });
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  world.env.LIXBLOGS_BASE_URL = mock.url;
  world.env.CONNECTOR_ENCRYPTION_KEY = "key";
  await signIn("u1");
  await signIn("u2");
});

const request = (path: string, method = "GET", body?: unknown, user = "u1") =>
  new Request(`https://chat.test${path}`, {
    method,
    headers: { cookie: `elixpo_session=token-${user}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const of = (id: string) => ({ params: Promise.resolve({ id }) });
const send = (body: object, user = "u1") =>
  ask(request("/api/chat", "POST", { pack: "balanced", ...body }, user), of(""));
const parse = (text: string) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentEvent);

/** Reads until an event of this type, then lets go, as a closed page does. */
async function until(response: Response, type: AgentEvent["type"]) {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!text.includes(`{"type":"${type}"`)) {
    const { done, value } = await reader.read();
    if (done) throw new Error(`no ${type}`);
    text += new TextDecoder().decode(value);
  }
  await reader.cancel();
  const seen = parse(text);
  const first = seen[0] as Extract<AgentEvent, { type: "started" }>;
  return { seen, chat: first.conversation_id, run: first.run_id };
}
const read = async (run: string, from = 0, user = "u1") =>
  events(request(`/api/runs/${run}/events?from=${from}`, "GET", undefined, user), of(run));

test("a turn goes on after the page closes, and rejoining gives the same message", async () => {
  const { seen, chat, run } = await until(await send({ text: "slow answer" }), "text");
  // One tab starts over, another goes on from the last event it had.
  const [whole, rest] = await Promise.all([
    read(run).then((r) => r.text()),
    read(run, seen.length).then((r) => r.text()),
  ]);
  const uninterrupted = parse(whole);
  expect([...seen, ...parse(rest)]).toEqual(uninterrupted);
  await Promise.all(world.waiting);
  const live = uninterrupted.reduce(applyEvent, [] as Part[]);
  const saved = await getMessageViews(chat);
  expect(saved.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(saved[1].parts).toEqual(live);
  expect(uninterrupted.at(-1)).toMatchObject({ type: "result", message_id: saved[1].id, finish_reason: "completed" });
});

test("opening a chat shows its running turn, and the list marks running and new answers", async () => {
  const { chat, run } = await until(await send({ text: "slow answer" }), "text");
  const chats = async () => ((await (await list(request("/api/chats"), of(""))).json()) as any).chats[0];
  expect(await chats()).toMatchObject({ id: chat, running: 1 });
  expect(await (await open(request("/"), of(chat))).json()).toMatchObject({ run, messages: [{ role: "user" }] });
  await Promise.all(world.waiting);
  expect(await chats()).toMatchObject({ running: 0, unread: 1 });
  expect(await (await open(request("/"), of(chat))).json()).toMatchObject({ run: null });
  expect(await chats()).toMatchObject({ unread: 0 });
});

test("only the owner can read or stop a turn, and stopping keeps what was written", async () => {
  const { chat, run } = await until(await send({ text: "slow answer" }), "text");
  const stopAs = async (user: string) => (await stop(request("/", "POST", {}, user), of(run))).status;
  expect([await stopAs("u2"), await stopAs("nobody")]).toEqual([404, 401]);
  expect((await read(run, 0, "u2")).status).toBe(404);
  expect(world.sql.prepare("SELECT status FROM runs").get()?.status).toBe("running");
  expect(await stopAs("u1")).toBe(204);
  await Promise.all(world.waiting);
  expect(world.sql.prepare("SELECT status FROM runs").get()?.status).toBe("cancelled");
  expect((await getMessageViews(chat))[1]).toMatchObject({ status: "cancelled" });
});

test("a chat runs one turn at a time", async () => {
  const { chat, run } = await until(await send({ text: "slow answer" }), "text");
  const second = await send({ text: "another", conversation_id: chat });
  expect(second.status).toBe(409);
  expect(await second.json()).toMatchObject({ error: { code: "running" } });
  await stop(request("/", "POST", {}), of(run));
  await Promise.all(world.waiting);
  expect(await getMessageViews(chat)).toHaveLength(2);
  expect((await send({ text: "another", conversation_id: chat })).status).toBe(200);
  await Promise.all(world.waiting);
});

test("a question can be answered after rejoining", async () => {
  mock.posts.clear();
  const { POST: connect } = await import("@/app/api/connectors/route");
  await connect(request("/", "POST", { kind: "blogs", token: "lix_pat_good" }), of(""));
  const { run } = await until(await send({ text: "write a blogpost" }), "tool_asking");
  const { seen } = await until(await read(run), "tool_asking");
  const asked = seen.at(-1) as Extract<AgentEvent, { type: "tool_asking" }>;
  expect((await approve(request("/", "POST", { answer: "once" }), of(asked.ask.id))).status).toBeLessThan(300);
  await Promise.all(world.waiting);
  expect(mock.posts.size).toBe(1);
});

test("a run that died is closed, keeps its text and lets the chat go on", async () => {
  const { chat } = await until(await send({ text: "hello" }), "text");
  await Promise.all(world.waiting);
  const [question] = await getMessageViews(chat);
  world.sql
    .prepare(
      `INSERT INTO runs (id, conversation_id, user_id, pack, model, status, started_at, claimed_at, request)
       VALUES ('dead', ?, 'u1', 'balanced', 'm', 'running', 0, 0, ?)`,
    )
    .run(chat, JSON.stringify({ answerId: "a2", questionId: question.id }));
  const lines = ['{"type":"text","text":"Half an ans"}'];
  const added = await closeLost(world.env.DB, "dead", lines);
  expect(parse(added.join("\n")).map((e) => e.type)).toEqual(["failed", "result"]);
  await closeLost(world.env.DB, "dead", lines);
  const rows = world.sql.prepare("SELECT status, content FROM messages WHERE id = 'a2'").all();
  expect(rows).toEqual([{ status: "failed", content: "Half an ans" }]);

  // The same without anyone closing it: the next message finds out.
  world.sql.exec("UPDATE runs SET status = 'running' WHERE id = 'dead'");
  expect((await read("dead")).status).toBe(410);
  world.sql.exec("UPDATE runs SET status = 'running' WHERE id = 'dead'");
  expect((await send({ text: "again", conversation_id: chat })).status).toBe(200);
  await Promise.all(world.waiting);
});

test("a run cannot be started twice or by guessing", async () => {
  const { run } = await until(await send({ text: "hello" }), "text");
  const call = async (id: string) => (await start(request("/", "POST"), of(id))).status;
  expect([await call(run), await call("made-up")]).toEqual([404, 404]);
  await Promise.all(world.waiting);
});

test("deleting a chat stops its turn", async () => {
  const { chat } = await until(await send({ text: "slow answer" }), "text");
  expect((await remove(request("/", "DELETE"), of(chat))).status).toBe(204);
  await Promise.all(world.waiting);
  for (const table of ["conversations", "messages", "runs"]) {
    expect(world.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(0);
  }
});

test("the source may split events anywhere", async () => {
  const text = '{"type":"text","text":"héllo"}\n\n{"type":"text","text":"b"}\n{"type":"result"}\n';
  const bytes = new TextEncoder().encode(text);
  const turn = new LiveTurn();
  const early = new Response(turn.read()).text();
  await turn.follow(
    new ReadableStream({
      start(sink) {
        for (let i = 0; i < bytes.length; i += 5) sink.enqueue(bytes.slice(i, i + 5));
        sink.close();
      },
    }),
  );
  turn.end();
  expect(turn.complete).toBe(true);
  expect(await early).toBe(text.replace("\n\n", "\n"));
  expect(await new Response(turn.read(2)).text()).toBe('{"type":"result"}\n');
});
