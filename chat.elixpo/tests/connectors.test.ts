import { createEmptyScene, encryptRemoteScene } from "@elixpo/lixsketch/mcp";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { POST as answer } from "@/app/api/approvals/[id]/route";
import { POST as ask } from "@/app/api/chat/route";
import { GET as callback } from "@/app/api/connectors/callback/route";
import { POST as draft } from "@/app/api/connectors/draft/route";
import { POST as connect, GET as list } from "@/app/api/connectors/route";
import { createArtifact } from "@/lib/agent/artifacts";
import type { AgentEvent } from "@/lib/agent/events";
import type { ToolContext } from "@/lib/agent/tools";
import { connectorTools } from "@/lib/connectors";
import { blocksToMarkdown, foreignBlocks, markdownToBlocks } from "@/lib/connectors/blocks";
import { startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  world.env.LIXBLOGS_BASE_URL = mock.url;
  mock.posts.clear();
  await signIn("u1");
});
afterEach(() => vi.unstubAllGlobals());

const request = (path: string, body?: unknown, user = "u1", cookies = "") =>
  new Request(`https://chat.test${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { cookie: `elixpo_session=token-${user}; ${cookies}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const none = { params: Promise.resolve({}) };
const add = async (body: object, user = "u1") => {
  const response = await connect(request("/api/connectors", body, user), none);
  return { status: response.status, body: (await response.json()) as any, headers: response.headers };
};
const ctx = (userId = "u1") =>
  ({ userId, conversationId: "", signal: new AbortController().signal }) as unknown as ToolContext;
const tool = async (name: string) => {
  const found = (await connectorTools("u1")).tools.find((t) => t.name === name);
  if (!found) throw new Error(`no ${name}`);
  return found;
};

/** Runs a turn and answers every question the same way. */
async function turn(text: string, reply: "once" | "always" | "no", conversation_id?: string, as = "u1") {
  const response = await ask(request("/api/chat", { pack: "balanced", text, conversation_id }), none);
  const events: AgentEvent[] = [];
  const reader = (response.body as ReadableStream<any>).pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const answers: number[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (buffer + value).split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const event = JSON.parse(line) as AgentEvent;
      events.push(event);
      if (event.type !== "tool_asking") continue;
      const params = { params: Promise.resolve({ id: event.ask.id }) };
      answers.push((await answer(request("/api/approvals/x", { answer: reply }, as), params)).status);
      if (as !== "u1") await answer(request("/api/approvals/x", { answer: "no" }), params);
    }
  }
  await Promise.all(world.waiting);
  const id = (events[0] as { conversation_id: string }).conversation_id;
  return { events, id, answers, asked: events.filter((e) => e.type === "tool_asking").length };
}

test("a wrong token is refused, and a good one is stored sealed", async () => {
  expect((await add({ kind: "blogs", token: "lix_pat_bad" })).status).toBe(400);
  expect((await add({ kind: "blogs", token: "lix_pat_good" })).status).toBe(200);
  const stored = JSON.stringify(world.sql.prepare("SELECT * FROM connectors").all());
  expect(stored).not.toContain("lix_pat_good");
  const seen = await (await list(request("/api/connectors"), none)).text();
  expect(seen).toContain("LixBlogs");
  expect(seen).not.toContain("secret");
});

test("a draft is saved only after the person says yes", async () => {
  await add({ kind: "blogs", token: "lix_pat_good" });
  const refused = await turn("write a blogpost", "no");
  expect(refused.events).toContainEqual(expect.objectContaining({ type: "tool_finished", detail: "You said no" }));
  expect(mock.posts.size).toBe(0);

  await signIn("u2");
  const stranger = await turn("write a blogpost", "once", undefined, "u2");
  expect(stranger.answers).toEqual([409]);
  expect(mock.posts.size).toBe(0);

  const first = await turn("write a blogpost", "always");
  expect([first.asked, mock.posts.size]).toEqual([1, 1]);
  const again = await turn("write a blogpost", "no", first.id);
  expect([again.asked, mock.posts.size]).toEqual([0, 2]);
  expect((await turn("write a blogpost", "no")).asked).toBe(1);
});

test("publishing asks every time and publishes what was shown", async () => {
  await add({ kind: "blogs", token: "lix_pat_good" });
  mock.posts.set("b1", { id: "b1", title: "T", status: "draft", content: [], version: 1 });
  const { id } = await turn("publish it", "always");
  expect(mock.posts.get("b1")?.status).toBe("published");
  expect((await turn("publish it", "no", id)).asked).toBe(1);

  const publish = await tool("blogs__publish_post");
  const args = { blog_id: "b1" };
  await publish.asks?.(args, ctx());
  mock.posts.get("b1").version++;
  await expect(publish.run(args, ctx())).rejects.toThrow("Someone changed this post");
});

test("a rewrite that would lose blocks is refused before asking", async () => {
  await add({ kind: "blogs", token: "lix_pat_good" });
  mock.posts.set("b1", { id: "b1", title: "T", status: "draft", version: 1, content: [{ type: "sketchBlock" }] });
  const revise = await tool("blogs__revise_post");
  await expect(revise.asks?.({ blog_id: "b1", version: '"v1"', content: "New" }, ctx())).rejects.toThrow("sketchBlock");
  expect(await revise.asks?.({ blog_id: "b1", version: '"v1"', title: "New" }, ctx())).toMatchObject({ always: true });
});

test("an artifact becomes a draft in one step", async () => {
  world.sql.exec(
    "INSERT INTO conversations (id, user_id, title, model, created_at, updated_at) VALUES ('c','u1','t','quick',0,0)",
  );
  const base = { userId: "u1", conversationId: "c", language: null };
  const { id } = await createArtifact({ ...base, title: "Notes", kind: "markdown", content: "# My post\n\nHello" });
  const send = async () => draft(request("/api/connectors/draft", { artifact_id: id }), none);
  expect((await send()).status).toBe(409);
  await add({ kind: "blogs", token: "lix_pat_good" });
  expect(await (await send()).json()).toEqual({ url: `${mock.url}/edit/b1` });
  expect(mock.posts.get("b1")).toMatchObject({ title: "My post", content: [{ type: "paragraph" }] });
});

test("Markdown survives the trip to blocks and back", () => {
  const text =
    "## Title\n\nSome **bold** and a [link](https://a.example/x).\n\n- one\n\n1. two\n\n- [x] done\n\n> said\n\n```js\nlet a = 1;\n\nlet b;\n```\n\n---";
  const blocks = markdownToBlocks(text);
  expect(blocksToMarkdown(blocks)).toBe(text);
  expect(foreignBlocks(blocks)).toEqual([]);
  expect(markdownToBlocks("| a | b |\n|---|---|\n| 1 | 2 |\n\nafter").map((b) => b.type)).toEqual([
    "codeBlock",
    "paragraph",
  ]);
});

/** An MCP server that needs a sign-in, with its own authorization server. */
function mcpServer() {
  const calls: any[] = [];
  let refreshes = 0;
  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const body = String(init?.body ?? "");
    const auth = new Headers(init?.headers).get("authorization");
    if (url.href === "https://tools.example/.well-known/oauth-protected-resource/mcp") {
      return Response.json({ resource: "https://tools.example/mcp", authorization_servers: ["https://id.example"] });
    }
    if (url.href === "https://id.example/.well-known/oauth-authorization-server") {
      return Response.json({
        authorization_endpoint: "https://id.example/authorize",
        token_endpoint: "https://id.example/token",
        registration_endpoint: "https://id.example/register",
      });
    }
    if (url.pathname === "/register") return Response.json({ client_id: "elixpo" }, { status: 201 });
    if (url.pathname === "/token") {
      const form = new URLSearchParams(body);
      const refresh = form.get("grant_type") === "refresh_token";
      if (refresh) refreshes++;
      else if (form.get("code") !== "good" || !form.get("code_verifier")) return Response.json({}, { status: 400 });
      return Response.json({
        access_token: refresh ? "new" : "old",
        refresh_token: "r",
        expires_in: refresh ? 600 : 1,
      });
    }
    if (url.href !== "https://tools.example/mcp") return new Response("", { status: 404 });
    if (auth !== "Bearer old" && auth !== "Bearer new") return new Response("", { status: 401 });
    const message = JSON.parse(body);
    if (!message.id) return new Response(null, { status: 202 });
    calls.push(message);
    const results: Record<string, unknown> = {
      initialize: { protocolVersion: "2025-06-18", serverInfo: { name: "Tasks" } },
      "tools/list": {
        tools: [
          { name: "find.tasks", annotations: { readOnlyHint: true }, inputSchema: { type: "object" } },
          { name: "add_task" },
          { name: "bad name!" },
        ],
      },
      "tools/call": { content: [{ type: "text", text: "Buy milk" }] },
    };
    const reply = JSON.stringify({ jsonrpc: "2.0", id: message.id, result: results[message.method] });
    if (message.method !== "tools/call") return Response.json(JSON.parse(reply));
    return new Response(`event: message\ndata: {"method":"notifications/progress"}\n\ndata: ${reply}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  vi.stubGlobal("fetch", vi.fn(handle));
  return { calls, refreshes: () => refreshes };
}

test("a remote server is found, signed in to, used and refreshed", async () => {
  const server = mcpServer();
  const { body, headers } = await add({ kind: "mcp", address: "https://tools.example/mcp" });
  const authorize = new URL(body.authorize);
  expect(authorize.origin).toBe("https://id.example");
  expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  const sealed = headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(sealed).not.toContain("verifier");
  const back = `/api/connectors/callback?code=good&state=${authorize.searchParams.get("state")}`;
  const finish = async (user: string, path = back) =>
    (await callback(request(path, undefined, user, sealed), none)).headers.get("location");

  await signIn("u2");
  expect(await finish("u2")).toContain("connector=failed");
  expect(await finish("u1", "/api/connectors/callback?code=good&state=other")).toContain("connector=failed");
  expect(await finish("u1")).toContain("connector=connected");

  const { tools } = await connectorTools("u1");
  expect(tools.map((t) => t.name)).toEqual(["tools_example__find_tasks", "tools_example__add_task"]);
  expect(tools.map((t) => Boolean(t.asks))).toEqual([false, true]);
  const results = await Promise.all([tools[0].run({ q: "milk" }, ctx()), tools[0].run({ q: "milk" }, ctx())]);
  expect(results.map((r) => r.output)).toEqual(["Buy milk", "Buy milk"]);
  expect(server.refreshes()).toBe(1);
  expect(server.calls.at(-1).params).toEqual({ name: "find.tasks", arguments: { q: "milk" } });
});

test("private addresses and plain HTTP cannot be connected", async () => {
  const reach = vi.fn();
  vi.stubGlobal("fetch", reach);
  for (const address of [
    "http://tools.example/mcp",
    "https://127.0.0.1/mcp",
    "https://localhost/",
    "https://a.internal/",
  ]) {
    expect((await add({ kind: "mcp", address })).status, address).toBe(400);
  }
  expect(reach).not.toHaveBeenCalled();
});

test("a canvas is read freely and changed only with a yes", async () => {
  const key = "A".repeat(43);
  const token = `lixmcp_${"t".repeat(43)}`;
  let data = await encryptRemoteScene(createEmptyScene("Plan"), key);
  let revision = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    expect(url.href).toBe("https://sketch.elixpo.com/api/mcp/workspaces/ws-12345");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    if (init?.method === "PUT") {
      data = JSON.parse(String(init.body)).encryptedData;
      revision++;
    }
    return Response.json({ encryptedData: data, revision });
  });
  const config = {
    mcpServers: {
      lixsketch: {
        command: "npx",
        args: ["-y", "@elixpo/lixsketch@latest", "--remote", "https://sketch.elixpo.com", "--workspace", "ws-12345"],
        env: { LIXSKETCH_AGENT_TOKEN: token, LIXSKETCH_ENCRYPTION_KEY: key },
      },
    },
  };
  expect((await add({ kind: "sketch", config: "nothing useful" })).status).toBe(400);
  expect((await add({ kind: "sketch", config: JSON.stringify(config, null, 2) })).status).toBe(200);
  expect(JSON.stringify(world.sql.prepare("SELECT secret FROM connectors").all())).not.toContain(key);

  const { tools, names } = await connectorTools("u1");
  expect(names).toEqual(["LixSketch (Plan)"]);
  expect(tools.map((t) => t.name)).not.toContain("sketch__canvas_new");
  const patch = await tool("sketch__canvas_apply_patch");
  const shape = { type: "rectangle", x: 0, y: 0, width: 80, height: 40 };
  const args = { operations: [{ op: "add", shape }] };
  expect(await patch.asks?.({ ...args, dryRun: true }, ctx())).toBeNull();
  expect(await patch.asks?.(args, ctx())).toMatchObject({ text: "add: 1", always: true });
  expect((await patch.run(args, ctx())).output).toContain("revision 1");
  expect((await (await tool("sketch__canvas_get")).run({}, ctx())).output).toContain("Plan");
});
