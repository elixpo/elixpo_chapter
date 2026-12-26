import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { GET as readAsset } from "@/app/api/assets/[id]/route";
import { POST as ask } from "@/app/api/chat/route";
import { PATCH as saveSettings } from "@/app/api/settings/route";
import { replaceOnce } from "@/lib/agent/artifacts";
import { type AgentEvent, applyEvent, type Part } from "@/lib/agent/events";
import { getMessages, messageView, setShared } from "@/lib/chat/db";
import { startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());

beforeEach(async () => {
  useMock(mock.url);
  await signIn("u1");
});

const request = (body: unknown, user = "u1", origin = "https://chat.test") =>
  new Request("https://chat.test/api/chat", {
    method: "POST",
    headers: { cookie: `elixpo_session=token-${user}`, origin, host: "chat.test" },
    body: JSON.stringify(body),
  });
const context = <T extends Record<string, string>>(params = {} as T) => ({ params: Promise.resolve(params) });
async function turn(body: Record<string, unknown>, user = "u1") {
  const response = await ask(request({ pack: "balanced", ...body }, user), context());
  const events = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as AgentEvent);
  await Promise.all(world.waiting);
  return { response, events, id: (events[0] as { conversation_id: string }).conversation_id };
}
const kinds = (events: AgentEvent[]) => [...new Set(events.map((e) => e.type))];

test("a search turn streams its steps and saves what it showed", async () => {
  const { events, id } = await turn({ text: "search the news" });
  expect(kinds(events)).toEqual([
    "started",
    "reasoning",
    "tool_started",
    "sources",
    "tool_finished",
    "text",
    "usage",
    "result",
  ]);
  const live = events.reduce(applyEvent, [] as Part[]);
  const saved = (await getMessages(id)).map(messageView);
  expect(saved.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(saved[1].parts).toEqual(live);
  const run = world.sql.prepare("SELECT status FROM runs").get();
  expect(run?.status).toBe("completed");
  expect(world.sql.prepare("SELECT SUM(credits) AS n FROM usage_ledger").get()?.n).toBeGreaterThan(0);
});

test("a generated image is private until the chat is shared", async () => {
  const { events, id } = await turn({ text: "draw a sun" });
  const asset = events.find((e) => e.type === "asset")?.asset;
  if (!asset) throw new Error("no asset");
  await signIn("u2");
  const open = async (cookie = "") =>
    (await readAsset(new Request("https://chat.test/x", { headers: { cookie } }), context({ id: asset.id }))).status;
  expect(await open("elixpo_session=token-u1")).toBe(200);
  expect([await open(), await open("elixpo_session=token-u2")]).toEqual([404, 404]);
  await setShared("u1", id, true);
  expect(await open()).toBe(200);
  await setShared("u1", id, false);
  expect(await open()).toBe(404);
});

test("the turn moves to the next model when the first is down", async () => {
  const { events } = await turn({ text: "down please" });
  expect(kinds(events)).toContain("progress");
  expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "completed" });
});

test("a follow-up sends the earlier messages, and an edit removes them", async () => {
  const { id } = await turn({ text: "first question" });
  await turn({ text: "second question", conversation_id: id });
  const sent = () =>
    mock.requests
      .filter((r: any) => r.body?.stream)
      .at(-1)
      ?.body.messages.filter((m: any) => m.role === "user");
  expect(sent()).toHaveLength(2);
  const [first] = await getMessages(id);
  await turn({ text: "changed", conversation_id: id, edit_message_id: first.id });
  expect(sent()).toHaveLength(1);
  expect(await getMessages(id)).toHaveLength(2);
});

test("a remembered fact reaches the next chat", async () => {
  await turn({ text: "remember my units" });
  await turn({ text: "hello" });
  const system = mock.requests.filter((r: any) => r.body?.stream).at(-1)?.body.messages[0].content;
  expect(system).toContain("Prefers metric units");
});

test("the picked model, effort, focus and manner reach the model", async () => {
  await saveSettings(
    new Request("https://chat.test/api/settings", {
      method: "PATCH",
      headers: { cookie: "elixpo_session=token-u1", origin: "https://chat.test", host: "chat.test" },
      body: JSON.stringify({ preferences: { persona: "teacher", nickname: "Ada", length: "nonsense" } }),
    }),
    context(),
  );
  await turn({ text: "hello", model: "anthropic/claude-haiku-5.5", effort: "high", focus: "document" });
  const sent = mock.requests.filter((r: any) => r.body?.stream).at(-1)?.body;
  expect(sent).toMatchObject({ model: "anthropic/claude-haiku-5.5", reasoning_effort: "high" });
  expect(sent.messages[0].content).toContain("The user is Ada.");
  expect(sent.messages[0].content).toContain("Teach.");
  expect(sent.messages[0].content).toContain("The user chose Document");
  const refused = async (model: string) =>
    (await ask(request({ pack: "balanced", text: "x", model }), context())).status;
  expect(await refused("anthropic/claude-opus-5.6")).toBe(402);
  expect(await refused("made/up")).toBe(400);
});

test("access rules", async () => {
  const { id } = await turn({ text: "mine" });
  await signIn("u2");
  const status = async (body: unknown, user?: string, origin?: string) =>
    (await ask(request(body, user, origin), context())).status;
  expect(await status({ pack: "balanced", text: "x", conversation_id: id }, "u2")).toBe(404);
  expect(await status({ pack: "deep", text: "x" })).toBe(402);
  expect(await status({ pack: "balanced", text: "x" }, "nobody")).toBe(401);
  expect(await status({ pack: "balanced", text: "x" }, "u1", "https://evil.test")).toBe(403);
  expect(await status({ pack: "nope", text: "x" })).toBe(400);
});

test("an artifact edit must match exactly one place", () => {
  expect(replaceOnce("a b c", "b", "$&")).toBe("a $& c");
  expect(() => replaceOnce("a b b", "b", "x")).toThrow();
  expect(() => replaceOnce("a", "z", "x")).toThrow();
});
