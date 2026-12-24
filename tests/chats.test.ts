import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { GET as readAsset } from "@/app/api/assets/[id]/route";
import { GET as library, POST as upload } from "@/app/api/assets/route";
import { POST as ask } from "@/app/api/chat/route";
import { POST as branch } from "@/app/api/chats/[id]/branch/route";
import { GET as open, DELETE as remove } from "@/app/api/chats/[id]/route";
import { POST as share } from "@/app/api/chats/[id]/share/route";
import { POST as version } from "@/app/api/chats/[id]/version/route";
import { updateArtifact } from "@/lib/agent/artifacts";
import type { AgentEvent } from "@/lib/agent/events";
import { getMessages, getMessageViews, listConversations, searchMessages, setShared } from "@/lib/chat/db";
import { sweepTemporary } from "@/lib/chat/remove";
import { loadTree, pathThrough } from "@/lib/chat/versions";
import { startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  mock.cloudinary.files.clear();
  await signIn("u1");
  await signIn("u2");
});

const request = (method = "GET", body?: unknown, user = "u1") =>
  new Request("https://chat.test/x", {
    method,
    headers: { cookie: `elixpo_session=token-${user}` },
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });
const of = (id: string) => ({ params: Promise.resolve({ id }) });
async function turn(body: object) {
  const response = await ask(request("POST", { pack: "balanced", ...body }), of(""));
  const events = (await response.text())
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as AgentEvent);
  await Promise.all(world.waiting);
  return { events, id: (events[0] as Extract<AgentEvent, { type: "started" }>).conversation_id };
}
const texts = async (id: string) => (await getMessages(id)).filter((m) => m.role === "user").map((m) => m.content);
const count = (sql: string) => Number(world.sql.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get()?.n);
const show = (id: string, message_id: string, user = "u1") => version(request("POST", { message_id }, user), of(id));

test("an edit keeps the old version, and moving between them moves the whole path", async () => {
  const { id } = await turn({ text: "octopus question" });
  await turn({ text: "follow up", conversation_id: id });
  const [first] = await getMessages(id);
  await turn({ text: "squid question", conversation_id: id, edit_message_id: first.id });
  expect(await texts(id)).toEqual(["squid question"]);
  const [edited] = await getMessageViews(id);
  expect(edited.versions).toEqual([first.id, edited.id]);

  // Search and sharing see only the version that is shown.
  expect(await searchMessages("u1", "octopus")).toHaveLength(0);
  expect(await searchMessages("u1", "squid")).toHaveLength(1);
  expect((await show(id, first.id, "u2")).status).toBe(404);
  expect((await show(id, first.id)).status).toBe(200);
  expect(await texts(id)).toEqual(["octopus question", "follow up"]);
  expect(await searchMessages("u1", "octopus")).toHaveLength(1);
  expect(await searchMessages("u1", "squid")).toHaveLength(0);

  // The model is sent the path that is shown.
  await turn({ text: "third", conversation_id: id });
  const sent = mock.requests.filter((r: any) => r.body?.stream).at(-1)?.body.messages;
  expect(sent.filter((m: any) => m.role === "user").map((m: any) => m.content)).toEqual([
    "octopus question",
    "follow up",
    "third",
  ]);
});

test("answering again keeps the first answer", async () => {
  const { id } = await turn({ text: "hello" });
  const [, before] = await getMessages(id);
  await turn({ text: "", conversation_id: id, regenerate: true });
  const [question, answer] = await getMessageViews(id);
  expect(question.versions).toBeUndefined();
  expect(answer.versions).toEqual([before.id, answer.id]);
  await show(id, before.id);
  expect((await getMessages(id))[1].id).toBe(before.id);
});

test("an answer comes back when trying again gives nothing", async () => {
  const { id } = await turn({ text: "hello" });
  const before = (await getMessages(id)).map((m) => m.id);
  world.env.POLLINATIONS_BASE_URL = "http://127.0.0.1:9";
  await turn({ text: "", conversation_id: id, regenerate: true });
  expect((await getMessages(id)).map((m) => m.id)).toEqual(before);
});

test("chats from before versions still work", async () => {
  world.sql.exec(`INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES ('old', 'u1', 't', 0, 0);
    INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES
      ('a', 'old', 'user', 'one', 1), ('b', 'old', 'assistant', 'two', 2),
      ('c', 'old', 'user', 'three', 3), ('d', 'old', 'assistant', 'four', 4);`);
  expect((await getMessageViews("old")).map((m) => [m.id, m.versions])).toEqual([
    ["a", undefined],
    ["b", undefined],
    ["c", undefined],
    ["d", undefined],
  ]);
  await turn({ text: "changed", conversation_id: "old", edit_message_id: "c" });
  expect(await texts("old")).toEqual(["one", "changed"]);
  await show("old", "c");
  expect((await getMessages("old")).map((m) => m.id)).toEqual(["a", "b", "c", "d"]);
  await turn({ text: "new start", conversation_id: "old", edit_message_id: "a" });
  expect(await texts("old")).toEqual(["new start"]);
  const tree = await loadTree(world.env.DB, "old");
  expect(pathThrough(tree, "b").slice(0, 2)).toEqual(["a", "b"]);
  expect(pathThrough(tree, "missing")).toEqual([]);
});

test("a branch copies the messages and artifacts, and leaves the first chat alone", async () => {
  const { id } = await turn({ text: "build an app" });
  await turn({ text: "later", conversation_id: id });
  const [, answer] = await getMessages(id);
  expect((await branch(request("POST", { message_id: answer.id }, "u2"), of(id))).status).toBe(404);
  const made = await branch(request("POST", { message_id: answer.id }), of(id));
  expect(made.status).toBe(201);
  const { chat } = (await made.json()) as any;
  expect(await texts(chat.id)).toEqual(["build an app"]);
  const artifact = (await getMessageViews(chat.id))[1].parts.flatMap((p) =>
    p.type === "artifact" ? [p.artifact.id] : [],
  )[0];
  await updateArtifact("u1", artifact, { content: "changed" });
  expect(count("artifacts")).toBe(2);
  expect(count("artifacts WHERE version = 1")).toBe(1);
  expect(await (await open(request(), of(chat.id))).json()).toMatchObject({
    origin: { id, title: expect.any(String) },
  });
  await remove(request("DELETE"), of(id));
  expect(await (await open(request(), of(chat.id))).json()).toMatchObject({ origin: { id, title: null } });
  expect(await texts(chat.id)).toEqual(["build an app"]);
});

test("pictures in a shared branch open for its readers", async () => {
  const { id, events } = await turn({ text: "draw a sun" });
  const asset = events.find((e) => e.type === "asset")!.asset;
  const [, answer] = await getMessages(id);
  const { chat } = (await (await branch(request("POST", { message_id: answer.id }), of(id))).json()) as any;
  const visit = async () => (await readAsset(new Request("https://chat.test/x"), of(asset.id))).status;
  expect(await visit()).toBe(404);
  await setShared("u1", chat.id, true);
  expect(await visit()).toBe(200);
});

const attach = async (name: string) => {
  const form = new FormData();
  form.set("file", new File(["notes"], name, { type: "text/plain" }));
  return ((await (await upload(request("POST", form), of(""))).json()) as any).asset.id as string;
};

test("a temporary chat leaves nothing behind", async () => {
  world.sql.exec(
    "INSERT INTO memories (id, user_id, content, created_at) VALUES ('m', 'u1', 'Lives near a reservoir', 0)",
  );
  const [mine, kept] = [await attach("mine.txt"), await attach("library.txt")];
  const before = mock.requests.length;
  const { id } = await turn({ text: "draw a sun", temporary: true, attachments: [mine, kept], uploads: [mine] });
  const calls = mock.requests.slice(before);
  expect(JSON.stringify(calls)).not.toContain("reservoir");
  expect(calls.flatMap((r: any) => r.body?.tools?.map((t: any) => t.function.name) ?? [])).not.toContain("remember");
  // Two steps of the turn and the picture: no call for a title.
  expect(calls.filter((r: any) => r.url.includes("chat/completions"))).toHaveLength(2);

  expect(await listConversations("u1")).toHaveLength(0);
  expect(await searchMessages("u1", "sun")).toHaveLength(0);
  const shown = async () => ((await (await library(request(), of(""))).json()) as any).assets.map((a: any) => a.id);
  expect(await shown()).toEqual([kept]);
  expect((await share(request("POST", {}), of(id))).status).toBe(400);
  expect((await remove(request("DELETE", undefined, "u2"), of(id))).status).toBe(404);

  expect(mock.cloudinary.files.size).toBeGreaterThan(0);
  expect((await remove(request("DELETE"), of(id))).status).toBe(204);
  expect(await shown()).toEqual([kept]);
  expect([count("conversations"), count("messages"), count("message_search"), count("assets")]).toEqual([0, 0, 0, 1]);
  expect(mock.cloudinary.files.size).toBe(0);
});

test("the cleanup ends temporary chats a day after their last message", async () => {
  await turn({ text: "draw a sun", temporary: true });
  await turn({ text: "hello" });
  await sweepTemporary();
  expect(count("conversations")).toBe(2);
  await sweepTemporary(Date.now() + 86_400_001);
  expect([count("conversations"), count("assets")]).toEqual([1, 0]);
  expect(mock.cloudinary.files.size).toBe(0);
});
