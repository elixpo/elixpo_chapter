import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { POST } from "@/app/api/crumb/v1/chat/completions/route";
import { GET as models } from "@/app/api/crumb/v1/models/route";
import { issueToken, revokeTokens } from "@/lib/code/gateway";
import { startMock } from "./mock-pollinations.mjs";
import { addUser, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());
beforeEach(() => {
  useMock(mock.url);
  mock.requests.length = 0;
  addUser("u1");
});

const MODEL = "openai/gpt-5.3-codex";
const issue = (change: Partial<Parameters<typeof issueToken>[0]> = {}) =>
  issueToken({
    userId: "u1",
    sessionId: "s1",
    runId: "r1",
    model: MODEL,
    pack: "code",
    maxCredits: 25,
    expiresAt: Date.now() + 60_000,
    ...change,
  });
const ask = (token: string, body: Record<string, unknown> = {}) =>
  POST(
    new Request("https://chat.test/api/crumb/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "hi" }], ...body }),
    }),
  );
const code = async (response: Response) => [response.status, ((await response.json()) as any).error.code];
const row = () => world.sql.prepare("SELECT * FROM gateway_tokens").get() as any;
const spent = () => world.sql.prepare("SELECT credits, model, run_id FROM usage_ledger").all() as any[];

test("a key streams a reply with tools and pays for it", async () => {
  const token = await issue();
  const tools = [{ type: "function", function: { name: "read_file", parameters: {} } }];
  const response = await ask(token, { tools, tool_choice: "required", model: `exec/${MODEL}`, user: "someone" });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const text = await response.text();
  expect(text).toContain("data: [DONE]");
  const sent = mock.requests.at(-1)?.body;
  expect(sent).toMatchObject({ model: MODEL, tools, tool_choice: "required", stream_options: { include_usage: true } });
  expect(sent).not.toHaveProperty("user");
  expect(sent.max_tokens).toBeLessThanOrEqual(32_000);
  const [entry] = spent();
  expect(entry).toMatchObject({ model: MODEL, run_id: "r1" });
  expect(row().used).toBe(entry.credits);
  expect(row().token_hash).not.toContain(token.slice(6));
  expect(JSON.stringify(row())).not.toContain(token);
});

test("a key is refused when expired, revoked, unknown or for another model", async () => {
  const token = await issue();
  expect(await code(await ask(token, { model: "anthropic/claude-opus-5.6" }))).toEqual([403, "model_not_allowed"]);
  expect(await code(await ask("crumb_nothing-like-a-real-key"))).toEqual([401, "invalid_api_key"]);
  expect(await code(await ask("k"))).toEqual([401, "invalid_api_key"]);
  expect(await code(await ask(await issue({ expiresAt: Date.now() - 1 })))).toEqual([401, "invalid_api_key"]);
  await revokeTokens("r1");
  expect(await code(await ask(token))).toEqual([401, "invalid_api_key"]);
  const list = await models(new Request("https://chat.test", { headers: { authorization: `Bearer ${token}` } }));
  expect(list.status).toBe(401);
  expect(mock.requests).toEqual([]);
  expect(spent()).toEqual([]);
});

test("a key is refused over its ceiling, also when requests come together", async () => {
  const small = await issue({ maxCredits: 2 });
  expect(await code(await ask(small))).toEqual([402, "credit_limit"]);
  expect(await revokeTokens("r1")).toEqual({ spent: true });

  const token = await issue({ runId: "r2", maxCredits: 25 });
  const answers = await Promise.all(Array.from({ length: 6 }, () => ask(token)));
  const passed = answers.filter((answer) => answer.ok);
  expect(passed.length).toBeGreaterThan(0);
  expect(passed.length).toBeLessThan(6);
  for (const answer of passed) await answer.text();
  const { used } = world.sql.prepare("SELECT used FROM gateway_tokens WHERE run_id = 'r2'").get() as any;
  expect(used).toBeLessThanOrEqual(25);
});

test("a person without credits is refused", async () => {
  world.sql
    .prepare(
      "INSERT INTO usage_ledger (id, user_id, day, kind, model, credits, created_at) VALUES ('x', 'u1', ?, 'text', 'm', 30, 0)",
    )
    .run(new Date().toISOString().slice(0, 10));
  expect(await code(await ask(await issue()))).toEqual([402, "out_of_credits"]);
});

test("a reply that is dropped half way is still paid for, once", async () => {
  const response = await ask(await issue());
  const reader = response.body!.getReader();
  await reader.read();
  await reader.cancel();
  await Promise.all(world.waiting);
  expect(spent()).toHaveLength(1);
  expect(row().used).toBe(spent()[0].credits);
});

test("a failed model gives the held credits back", async () => {
  world.env.POLLINATIONS_BASE_URL = `${mock.url}/nowhere`;
  const response = await ask(await issue());
  expect(response.status).toBe(404);
  expect(row().used).toBe(0);
  expect(spent()).toEqual([]);
});

test("a request that is not a chat completion or is too large is refused", async () => {
  const token = await issue();
  expect(await code(await ask(token, { messages: "x" }))).toEqual([400, "bad_request"]);
  const big = "x".repeat(4 * 1024 * 1024 + 1);
  expect(await code(await ask(token, { messages: [{ role: "user", content: big }] }))).toEqual([413, "too_large"]);
});
