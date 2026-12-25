import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { POST as ask } from "@/app/api/chat/route";
import { DELETE as cancelRoute } from "@/app/api/research/[id]/route";
import { GET as readEvents } from "@/app/api/runs/[id]/events/route";
import { POST as stopRoute } from "@/app/api/runs/[id]/stop/route";
import { getArtifact } from "@/lib/agent/artifacts";
import type { AgentEvent, ResearchPlan } from "@/lib/agent/events";
import { PLANS } from "@/lib/billing/plans";
import { branchChat } from "@/lib/chat/branch";
import { getMessages, messageView } from "@/lib/chat/db";
import { closeLost } from "@/lib/chat/lost";
import { removeChat } from "@/lib/chat/remove";
import { researchModels } from "@/lib/research/plan";
import { applyVerdicts, checkText, parseReport, renderReport, sentences, tidy } from "@/lib/research/report";
import { excerpt, runResearch } from "@/lib/research/run";
import { startMock } from "./mock-pollinations.mjs";
import { research } from "./mock-research.mjs";
import { signIn, useMock, world } from "./setup";

let mock: Awaited<ReturnType<typeof startMock>>;
beforeAll(async () => {
  mock = await startMock(0, { delay: 0 });
});
afterAll(() => mock.close());
beforeEach(async () => {
  useMock(mock.url);
  mock.requests.length = 0;
  Object.assign(research, { costly: false, clarify: "", hold: 0 });
  await signIn("u1");
});

const request = (user: string, body?: unknown, signal?: AbortSignal) =>
  new Request("https://chat.test/x", {
    method: body ? "POST" : "DELETE",
    signal,
    headers: { cookie: `elixpo_session=token-${user}`, origin: "https://chat.test", host: "chat.test" },
    body: body ? JSON.stringify(body) : undefined,
  });
const params = <T extends Record<string, string>>(value = {} as T) => ({ params: Promise.resolve(value) });
const post = (body: Record<string, unknown>, user = "u1") =>
  ask(request(user, { pack: "balanced", ...body }), params());
async function turn(body: Record<string, unknown>, user = "u1") {
  const response = await post(body, user);
  const events = (await response.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as AgentEvent);
  await Promise.all(world.waiting);
  return events;
}
async function makePlan(user = "u1") {
  const events = await turn({ text: "Research ocean exploration", focus: "research" }, user);
  const plan = events.find((e) => e.type === "plan")?.plan as ResearchPlan;
  return { plan, chat: (events[0] as { conversation_id: string }).conversation_id, events };
}
const start = (plan: ResearchPlan, chat: string, change = {}) => ({
  conversation_id: chat,
  research: { id: plan.id, questions: plan.questions, answer: "", ...change },
});
const givePlan = (tier: string, user = "u1") =>
  world.sql
    .prepare(
      "INSERT INTO entitlements (user_id, tier, status, active, version, updated_at) VALUES (?, ?, 'active', 1, 1, 0)",
    )
    .run(user, tier);
const status = (id: string) => world.sql.prepare("SELECT status FROM research_runs WHERE id = ?").get(id)?.status;
const credits = () => Number(world.sql.prepare("SELECT COALESCE(SUM(credits), 0) AS n FROM usage_ledger").get()?.n);
const cardOf = async (chat: string) =>
  (await getMessages(chat))
    .map(messageView)
    .flatMap((m) => m.parts.flatMap((p) => (p.type === "plan" ? [p.plan] : [])))[0];

test("a plan comes first and nothing is searched before it is started", async () => {
  research.clarify = "Which ocean?";
  const { plan, chat } = await makePlan();
  expect(plan).toMatchObject({ state: "waiting", ask: "Which ocean?", max: { questions: 3, pages: 4 } });
  expect(plan.questions).toHaveLength(2);
  // A new free account can afford its one report.
  expect(plan.cost.base + 3 * plan.cost.perQuestion).toBeLessThanOrEqual(28);
  expect(mock.requests.some((r: any) => /sonar/.test(r.body?.model))).toBe(false);
  expect(await cardOf(chat)).toEqual(plan);
  expect(status(plan.id)).toBe("planned");
});

test("a started plan becomes a checked report with numbered sources", async () => {
  givePlan("plus");
  const { plan, chat } = await makePlan();
  const before = credits();
  const events = await turn(start(plan, chat, { questions: ["Which reefs were mapped in 2026?", "Second"] }));
  expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "completed" });
  const made = events.find((e) => e.type === "artifact")?.artifact;
  if (!made) throw new Error("no report");
  const { content } = await getArtifact("u1", made.id);

  // The invented total cites a page that does not say it, so the sentence and its empty heading are gone.
  expect(content).not.toContain("900 million");
  expect(content).not.toContain("## Costs");
  expect(content).toMatch(/\d+ of \d+ cited claims checked, 1 removed\./);
  // A fact whose quote is not on the page never reaches the report, and neither does a planted link.
  expect(content).not.toContain("prize");
  expect(content).not.toContain("evil.example");
  expect(content).toMatch(/3 kilometres long.* \[\\\[\d\\\]\]\(https:\/\/example\.com\/reef\)\./);
  expect(content).toMatch(/## Sources\n\n1\. \[.+\]\(https:\/\//);

  const tools = events.filter((e) => e.type === "tool_started").map((e) => e.name);
  expect(tools.slice(0, 2)).toEqual(["research_question", "research_question"]);
  expect(tools).toEqual(expect.arrayContaining(["research_gaps", "research_write", "research_check"]));
  expect(events.some((e) => e.type === "progress" && /pages? read, \d+ credits, \d+ s$/.test(e.label))).toBe(true);
  const spent = credits() - before;
  const shown = plan.cost.base + 2 * plan.cost.perQuestion;
  expect(spent).toBeLessThanOrEqual(Math.ceil(shown * (1 + plan.margin)));
  expect(world.sql.prepare("SELECT status, spent FROM research_runs").get()).toEqual({ status: "done", spent });
  expect(await cardOf(chat)).toMatchObject({
    state: "started",
    questions: ["Which reefs were mapped in 2026?", "Second"],
  });
});

test("a run that costs the most it can stays under the number on its card", async () => {
  givePlan("plus");
  const { plan, chat } = await makePlan();
  research.costly = true;
  const before = credits();
  const events = await turn(start(plan, chat));
  const shown = plan.cost.base + plan.questions.length * plan.cost.perQuestion;
  expect(world.sql.prepare("SELECT ceiling FROM research_runs").get()?.ceiling).toBe(Math.ceil(shown * 1.1));
  expect(credits() - before).toBeLessThanOrEqual(Math.ceil(shown * 1.1));
  expect(events.some((e) => e.type === "artifact")).toBe(true);
});

test("the ceiling holds however low it is, and what was found is still written", async () => {
  const { chat } = await makePlan();
  research.costly = true;
  const models = await researchModels("balanced", PLANS.max);
  const cutReports: number[] = [];
  for (const ceiling of [1, 5, 8, 12, 16, 24, 40]) {
    const before = credits();
    const events: AgentEvent[] = [];
    const questions = ["One?", "Two?", "Three?", "Four?", "Five?"];
    const { made, cut } = await runResearch({
      userId: "u1",
      conversationId: chat,
      runId: `r${ceiling}`,
      plan: PLANS.max,
      run: { id: "x", title: "Oceans", question: "Oceans?", questions, answer: "", ceiling, models },
      signal: new AbortController().signal,
      addCredits: () => {},
      emit: (event) => events.push(event),
    });
    expect(credits() - before, `ceiling ${ceiling}`).toBeLessThanOrEqual(ceiling);
    const report = events.find((e) => e.type === "artifact")?.artifact;
    expect(Boolean(report)).toBe(made);
    if (!report) continue;
    const { content } = await getArtifact("u1", report.id);
    expect(content.includes("The credit limit was reached"), `ceiling ${ceiling}`).toBe(cut);
    if (cut) cutReports.push(ceiling);
  }
  expect(cutReports.length).toBeGreaterThan(1);
});

test("a plan runs once, a free account gets one report a day, and a deleted chat does not give it back", async () => {
  const first = await makePlan();
  const second = await makePlan();
  world.sql.exec("INSERT INTO credit_purchases VALUES ('c', 'u1', 1000, 'USD', 0, 0)");
  await turn(start(first.plan, first.chat));
  expect((await post(start(first.plan, first.chat))).status).toBe(409);
  world.sql.prepare("DELETE FROM conversations WHERE id = ?").run(first.chat);
  const refused = await post(start(second.plan, second.chat));
  expect(refused.status).toBe(402);
  expect(((await refused.json()) as any).error.message).toContain("one research report a day");
  const again = await turn({ text: "Research more", focus: "research" });
  expect(again.find((e) => e.type === "failed")).toMatchObject({ code: "upgrade_required" });
});

test("a run needs its credits before it starts", async () => {
  const { plan, chat } = await makePlan();
  world.sql.exec(`INSERT INTO usage_ledger (id, user_id, day, kind, model, credits, extra, created_at)
    VALUES ('x', 'u1', '${new Date().toISOString().slice(0, 10)}', 'text', 'm', 20, 0, 0)`);
  expect((await post(start(plan, chat))).status).toBe(402);
  expect(status(plan.id)).toBe("planned");
});

test("another person cannot start or cancel a plan", async () => {
  const { plan, chat } = await makePlan();
  await signIn("u2");
  expect((await post(start(plan, chat), "u2")).status).toBe(404);
  const own = await makePlan("u2");
  expect((await post(start(plan, own.chat), "u2")).status).toBe(404);
  expect((await cancelRoute(request("u2"), params({ id: plan.id }))).status).toBe(409);
  expect(status(plan.id)).toBe("planned");
  expect((await cancelRoute(request("u1"), params({ id: plan.id }))).status).toBe(204);
  expect((await cardOf(chat)).state).toBe("cancelled");
  expect((await post(start(plan, chat))).status).toBe(409);
});

/** Starts a plan and lets go of the answer once it is going, as a closed page does. */
async function startAndLeave() {
  const { plan, chat } = await makePlan();
  research.hold = 100;
  const reader = (await post(start(plan, chat))).body!.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return { plan, chat, run: JSON.parse(new TextDecoder().decode(value).split("\n")[0]).run_id as string };
}

test("a run goes on after the page closes and can be rejoined from the start", async () => {
  const { plan, chat, run } = await startAndLeave();
  const all = await (await readEvents(request("u1"), params({ id: run }))).text();
  await Promise.all(world.waiting);
  const events = all
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as AgentEvent);
  expect(events[0].type).toBe("started");
  expect(events.some((e) => e.type === "artifact")).toBe(true);
  expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "completed" });
  expect(status(plan.id)).toBe("done");
  const saved = (await getMessages(chat)).map(messageView);
  expect(saved.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
  expect(saved[2].parts.some((p) => p.type === "artifact")).toBe(true);
});

test("stop ends a run, for its owner only", async () => {
  const { plan, run } = await startAndLeave();
  await new Promise((resolve) => setTimeout(resolve, 150));
  await signIn("u2");
  expect((await stopRoute(request("u2", {}), params({ id: run }))).status).toBe(404);
  expect((await stopRoute(request("u1", {}), params({ id: run }))).status).toBe(204);
  await Promise.all(world.waiting);
  expect(status(plan.id)).toBe("stopped");
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM artifacts").get()?.n).toBe(0);
  const calls = mock.requests.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(mock.requests.length).toBe(calls);
});

test("a run whose work died gives the plan back", async () => {
  const { plan, chat } = await makePlan();
  world.sql.prepare("UPDATE research_runs SET status = 'running', run_id = 'dead', day = 'x'").run();
  world.sql
    .prepare(
      `INSERT INTO runs (id, conversation_id, user_id, pack, model, status, started_at, claimed_at, request)
       VALUES ('dead', ?, 'u1', 'balanced', 'm', 'running', 0, 0, '{}')`,
    )
    .run(chat);
  await closeLost(world.env.DB, "dead", []);
  expect(status(plan.id)).toBe("planned");
  const events = await turn(start(plan, chat));
  expect(events.at(-1)).toMatchObject({ type: "result", finish_reason: "completed" });
});

test("a branch can start the plan it was copied with, and only one of them can", async () => {
  givePlan("plus");
  const { plan, chat } = await makePlan();
  const branch = await branchChat("u1", chat, (await getMessages(chat)).at(-1)!.id);
  await turn(start(plan, branch.id));
  expect(status(plan.id)).toBe("done");
  expect((await cardOf(chat)).state).toBe("started");
  expect((await post(start(plan, chat))).status).toBe(409);
});

test("deleting a chat removes what was asked, and a temporary one leaves no text", async () => {
  const events = await turn({ text: "Research ocean exploration", focus: "research", temporary: true });
  const chat = (events[0] as { conversation_id: string }).conversation_id;
  const plan = events.find((e) => e.type === "plan")?.plan as ResearchPlan;
  await turn(start(plan, chat));
  await removeChat("u1", chat);
  expect(world.sql.prepare("SELECT question, title, status FROM research_runs").all()).toEqual([
    { question: "", title: "", status: "done" },
  ]);
  for (const table of ["messages", "artifacts", "runs"]) {
    expect(world.sql.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n, table).toBe(0);
  }
});

const source = (n: number) => ({ n, title: `Page ${n}`, url: `https://example.com/${n}(a)`, text: "" });

test("sentences keep their citations and are not cut at abbreviations", () => {
  expect(sentences("Dr. Lee paid 3.5 million. [1] It rose [2]. The U.S. Navy agreed.")).toEqual([
    "Dr. Lee paid 3.5 million. [1]",
    "It rose [2].",
    "The U.S. Navy agreed.",
  ]);
});

test("a check removes, corrects and renumbers", () => {
  const draft = tidy("# T\n\nIt rose [2, 9]. It fell [1]. It turned [3][1].\n\n| a | b |\n|---|---|\n| x | 5 [2] |");
  const sources = [source(1), source(2), source(3)];
  const { lines, claims } = parseReport(draft, sources);
  expect(claims.map((c) => c.cites)).toEqual([[2], [1], [3, 1], [2]]);
  const result = applyVerdicts(
    claims,
    new Map([
      ["0:2", { support: "yes" }],
      ["1:1", { support: "no" }],
      ["2:3", { support: "no" }],
      ["2:1", { support: "partly", fix: "It turned slowly." }],
    ]),
  );
  expect(checkText(result)).toBe("3 of 4 cited claims checked, 1 removed, 1 corrected");
  const { markdown } = renderReport({ title: "T", lines, gone: result.gone, sources, notes: ["n"] });
  expect(markdown).toContain(
    "It rose [\\[1\\]](https://example.com/2%28a%29). It turned slowly [\\[2\\]](https://example.com/1%28a%29).",
  );
  expect(markdown).toContain("| x | 5 [\\[1\\]](https://example.com/2%28a%29) |");
  expect(markdown).not.toContain("It fell");
});

test("a long page keeps its start and the parts about the question", () => {
  const page = `${"start ".repeat(400)}${"filler ".repeat(6000)}the volcano erupted ${"filler ".repeat(500)}`;
  const kept = excerpt(page, "When did the volcano erupt?");
  expect(kept.length).toBeLessThanOrEqual(14_000);
  expect(kept.startsWith("start")).toBe(true);
  expect(kept).toContain("volcano");
});
