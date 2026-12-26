import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { POST as ask } from "@/app/api/chat/route";
import type { AgentEvent } from "@/lib/agent/events";
import { fileName, parseCell, pythonTool } from "@/lib/agent/python";
import type { ToolContext } from "@/lib/agent/tools";
import { PLANS } from "@/lib/billing/plans";
import { findSandbox, sweepSandboxes } from "@/lib/sandbox/lifecycle";
import { saveAsset } from "@/lib/server/storage";
import { startMock } from "./mock-pollinations.mjs";
import { signIn, useMock, useSandboxes, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  useSandboxes(mock.url);
  mock.sandboxes.full = 0;
  await signIn("u1");
});

async function turn(text: string, extra: Record<string, unknown> = {}, user = "u1") {
  const response = await ask(
    new Request("https://chat.test/api/chat", {
      method: "POST",
      headers: { cookie: `elixpo_session=token-${user}` },
      body: JSON.stringify({ pack: "balanced", text, ...extra }),
    }),
    { params: Promise.resolve({}) },
  );
  const events = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as AgentEvent);
  await Promise.all(world.waiting);
  return { events, id: (events[0] as { conversation_id: string }).conversation_id };
}
const of = <T extends AgentEvent["type"]>(events: AgentEvent[], type: T) =>
  events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type);
const lastTool = () =>
  mock.requests
    .filter((r: any) => r.body?.stream)
    .at(-1)
    ?.body.messages.findLast((m: any) => m.role === "tool").content as string;
const running = () => mock.sandboxes.machines.size;

const CSV = "region,amount\nNorth,120\nSouth,\nEast,80\nWest,200\n";
const upload = (user = "u1") =>
  saveAsset({
    userId: user,
    media: { bytes: new ArrayBuffer(0), mime: "text/plain" },
    origin: "upload",
    name: "sales.csv",
    textContent: CSV,
  });

test("an uploaded CSV gives a chart and a cleaned file", async () => {
  const file = await upload();
  const { events, id } = await turn("analyse this", { attachments: [file.id] });
  const [started, printed] = of(events, "tool_output");
  expect(started.code).toContain("csv.DictReader");
  expect(printed.output).toContain("Kept 3 of 4 rows");
  expect(of(events, "asset").map((e) => [e.asset.kind, e.asset.name])).toEqual([
    ["file", "sales-clean.csv"],
    ["image", "sales.png"],
  ]);
  const clean = world.sql.prepare("SELECT * FROM assets WHERE name = 'sales-clean.csv'").get() as any;
  expect(clean.text_content.replaceAll("\r", "")).toBe("region,amount\nNorth,120\nEast,80\nWest,200\n");
  expect([clean.user_id, clean.conversation_id]).toEqual(["u1", id]);
  const time = world.sql.prepare("SELECT * FROM usage_ledger WHERE kind = 'sandbox'").all() as any[];
  // Five minutes of 2 processors and 2 GB is 2.8 credits.
  expect(time.map((row) => [row.credits, row.model])).toEqual([[3, "sandbox/python"]]);
  const machine = mock.sandboxes.made.at(-1);
  expect(machine).toMatchObject({
    allow_internet_access: false,
    autoPause: false,
    network: { allowPublicTraffic: false },
  });
  expect(JSON.stringify(machine.metadata)).not.toContain("u1");
});

test("variables stay between runs of one chat, and another chat has its own", async () => {
  const { events, id } = await turn("count up");
  expect(of(events, "tool_output")[1].output).toBe("n is 1\n");
  const made = mock.sandboxes.made.length;
  const again = await turn("count again", { conversation_id: id });
  expect(of(again.events, "tool_output")[1].output).toBe("n is 2\n");
  expect(mock.sandboxes.made.length).toBe(made);
  expect(of((await turn("count up")).events, "tool_output")[1].output).toBe("n is 1\n");
  expect(mock.sandboxes.made.length).toBe(made + 1);
});

test("a sandbox that vanished is replaced, and the model is told", async () => {
  const { id } = await turn("count up");
  const row = await findSandbox("python", id);
  mock.sandboxes.machines.delete(row?.remote_id);
  const { events } = await turn("count again", { conversation_id: id });
  expect(of(events, "tool_output")[1].output).toBe("n is 1\n");
  expect(lastTool()).toContain("This is a new sandbox");
});

test("a broken run ends the sandbox and says so", async () => {
  const before = running();
  mock.sandboxes.breakOn = "runner.py";
  const { events, id } = await turn("count up");
  expect(of(events, "tool_finished")[0]).toMatchObject({ success: false });
  expect(running()).toBe(before);
  expect(await findSandbox("python", id)).toBeNull();
});

test("when all sandboxes are in use the person is told", async () => {
  mock.sandboxes.full = 5;
  const { events, id } = await turn("count up");
  expect(of(events, "tool_finished")[0].detail).toContain("All sandboxes are in use");
  expect(await findSandbox("python", id)).toBeNull();
});

test("an idle sandbox makes room for a new one", async () => {
  const { id } = await turn("count up");
  world.sql.prepare("UPDATE sandboxes SET used_at = 1").run();
  mock.sandboxes.full = 1;
  const { events } = await turn("count up");
  expect(of(events, "tool_finished")[0].success).toBe(true);
  expect(await findSandbox("python", id)).toBeNull();
});

test("the sweep deletes expired and unknown sandboxes, and only ours", async () => {
  const { id } = await turn("count up");
  const row = await findSandbox("python", id);
  world.sql.prepare("UPDATE sandboxes SET lease_until = 1").run();
  const old = new Date(Date.now() - 3_600_000).toISOString();
  const machine = (name: string, metadata: object) =>
    mock.sandboxes.machines.set(name, { id: name, home: `${mock.sandboxes.root}/${name}`, startedAt: old, metadata });
  machine("stray", { app: "elixpo-chat", site: "chat.test", purpose: "code" });
  machine("other-site", { app: "elixpo-chat", site: "chat.elixpo.com" });
  machine("personal", {});
  await sweepSandboxes();
  const left = [...mock.sandboxes.machines.keys()];
  expect(left).toEqual(expect.arrayContaining(["other-site", "personal"]));
  expect(left).not.toContain("stray");
  expect(left).not.toContain(row?.remote_id);
  expect(await findSandbox("python", id)).toBeNull();
});

test("a scheduled task cannot spend more on sandboxes than its limit", async () => {
  const run = (left: number) =>
    pythonTool.run({ code: "print(1)" }, {
      userId: "u1",
      plan: PLANS.free,
      conversationId: "c1",
      runId: "r1",
      signal: new AbortController().signal,
      addCredits: () => {},
      creditsLeft: () => left,
    } as unknown as ToolContext);
  const made = mock.sandboxes.made.length;
  await expect(run(2)).rejects.toMatchObject({ code: "task_limit" });
  expect(mock.sandboxes.made.length).toBe(made);
  expect((await run(3)).printed).toBe("1\n");
});

test("the tool is offered only when sandboxes are switched on", async () => {
  world.env.SANDBOXES = "";
  await turn("hello");
  const tools = mock.requests
    .filter((r: any) => r.body?.stream)
    .at(-1)
    ?.body.tools.map((t: any) => t.function.name);
  expect(tools).toContain("web_search");
  expect(tools).not.toContain("run_python");
});

test("file names are made safe and the runner's answer is not trusted", () => {
  const taken = new Set<string>();
  expect(fileName("../../.bashrc", taken)).toBe("bashrc");
  expect([fileName("a.csv", taken), fileName("A.csv", taken)]).toEqual(["a.csv", "A-2.csv"]);
  expect(parseCell("nonsense")).toBeNull();
  const files = [{ path: "../x", size: 1 }, { path: "/etc/passwd", size: 1 }, { path: "ok.png", size: 2 }, null];
  expect(parseCell(JSON.stringify({ output: "x", files }))?.files).toEqual([{ path: "ok.png", size: 2 }]);
});
