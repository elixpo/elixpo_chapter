import { afterAll, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { POST as approve } from "@/app/api/approvals/[id]/route";
import { POST as ask } from "@/app/api/chat/route";
import { POST as cron } from "@/app/api/cron/tasks/route";
import { PATCH as change, DELETE as remove } from "@/app/api/tasks/[id]/route";
import { POST as runNow } from "@/app/api/tasks/[id]/run/route";
import { POST as create, GET as list } from "@/app/api/tasks/route";
import type { AgentEvent } from "@/lib/agent/events";
import { getMessageViews } from "@/lib/chat/db";
import { claimTask, runDueTasks } from "@/lib/tasks/run";
import { isTimeZone, nextRun, type Schedule, whenText as say, scheduleProblem } from "@/lib/tasks/schedule";
import { requireTask } from "@/lib/tasks/store";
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
  world.env.CRON_SECRET = "cron";
  await signIn("u1");
  await signIn("u2");
});

const at = (iso: string) => Date.parse(iso);
const next = (schedule: Partial<Schedule>, after: string) => {
  const run = nextRun({ repeat: "daily", time: "08:00", zone: "UTC", ...schedule }, at(after));
  return run === null ? null : new Date(run).toISOString().slice(0, 16);
};

test("the next run follows the person's clock across daylight saving", () => {
  const berlin = { zone: "Europe/Berlin" };
  // Clocks go forward on 28 March 2027 and back on 31 October 2027.
  expect(next(berlin, "2027-03-27T06:00Z")).toBe("2027-03-27T07:00");
  expect(next(berlin, "2027-03-27T07:00Z")).toBe("2027-03-28T06:00");
  expect(next(berlin, "2027-10-30T06:00Z")).toBe("2027-10-31T07:00");
  // 02:30 does not exist on that night, and happens twice on the other.
  expect(next({ ...berlin, time: "02:30" }, "2027-03-27T12:00Z")).toBe("2027-03-28T01:30");
  expect(next({ ...berlin, time: "02:30" }, "2027-10-30T12:00Z")).toBe("2027-10-31T00:30");
  expect(next({ ...berlin, time: "02:30" }, "2027-10-31T00:30Z")).toBe("2027-11-01T01:30");
  // Southern hemisphere, half-hour shift, and a skipped midnight.
  expect(next({ zone: "Australia/Lord_Howe" }, "2027-10-02T00:00Z")).toBe("2027-10-02T21:00");
  expect(next({ zone: "Africa/Cairo", time: "00:15" }, "2027-04-29T12:00Z")).toBe("2027-04-29T22:15");
  expect(next({ zone: "America/New_York" }, "2027-03-14T11:59Z")).toBe("2027-03-14T12:00");
});

test("the day is the person's day, not the server's", () => {
  expect(next({ zone: "Pacific/Auckland" }, "2027-06-10T21:00Z")).toBe("2027-06-11T20:00");
  expect(next({ zone: "Asia/Kolkata", repeat: "weekdays" }, "2027-06-11T03:00Z")).toBe("2027-06-14T02:30");
  // Sunday evening in Honolulu is Monday in UTC.
  expect(next({ zone: "Pacific/Honolulu", repeat: "weekly", days: [0], time: "20:00" }, "2027-06-13T12:00Z")).toBe(
    "2027-06-14T06:00",
  );
});

test("each kind of repeat", () => {
  expect(next({ repeat: "weekdays" }, "2027-06-11T09:00Z")).toBe("2027-06-14T08:00");
  expect(next({ repeat: "weekly", days: [2, 4] }, "2027-06-08T08:00Z")).toBe("2027-06-10T08:00");
  expect(next({ repeat: "weekly", days: [2] }, "2027-06-08T08:00Z")).toBe("2027-06-15T08:00");
  expect(next({ repeat: "monthly", monthDay: 31 }, "2027-01-31T08:00Z")).toBe("2027-02-28T08:00");
  expect(next({ repeat: "monthly", monthDay: 31 }, "2028-02-01T08:00Z")).toBe("2028-02-29T08:00");
  expect(next({ repeat: "monthly", monthDay: 5 }, "2027-12-05T08:00Z")).toBe("2028-01-05T08:00");
  expect(next({ repeat: "once", date: "2027-06-01" }, "2027-05-01T00:00Z")).toBe("2027-06-01T08:00");
  expect(next({ repeat: "once", date: "2027-06-01" }, "2027-06-01T08:00Z")).toBeNull();
  expect(say({ repeat: "weekly", time: "08:00", zone: "UTC", days: [0, 1, 3] })).toBe(
    "Every Monday, Wednesday and Sunday at 08:00",
  );
  expect(say({ repeat: "monthly", time: "08:00", zone: "UTC", monthDay: 22 })).toBe(
    "On the 22nd of every month at 08:00",
  );
});

test("bad schedules are refused", () => {
  const good: Schedule = { repeat: "daily", time: "08:00", zone: "UTC" };
  expect(scheduleProblem(good)).toBeNull();
  for (const wrong of [
    { time: "24:00" },
    { time: "8" },
    { zone: "Mars/Base" },
    { repeat: "hourly" as any },
    { repeat: "once" as const, date: "2027-02-30" },
    { repeat: "weekly" as const, days: [] },
    { repeat: "weekly" as const, days: [7] },
    { repeat: "monthly" as const, monthDay: 32 },
  ]) {
    expect(scheduleProblem({ ...good, ...wrong }), JSON.stringify(wrong)).toBeTypeOf("string");
  }
  expect(isTimeZone("Europe/Berlin")).toBe(true);
});

const request = (method = "GET", body?: unknown, user = "u1") =>
  new Request("https://chat.test/x", {
    method,
    headers: { cookie: `elixpo_session=token-${user}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const of = (id = "") => ({ params: Promise.resolve({ id }) });
const TASK = { title: "News", prompt: "search the news", repeat: "daily", time: "08:00", zone: "Europe/Berlin" };
const add = async (task: object = {}, user = "u1") => {
  const response = await create(request("POST", { ...TASK, ...task }, user), of());
  return { status: response.status, task: ((await response.json()) as any).task };
};
const tasks = async (user = "u1") => ((await (await list(request("GET", undefined, user), of())).json()) as any).tasks;
const due = (id: string) => world.sql.prepare("UPDATE tasks SET next_run_at = 1 WHERE id = ?").run(id);
const callCron = async (secret = "cron") => {
  const response = await cron(
    new Request("https://chat.test/x", { method: "POST", headers: { authorization: `Bearer ${secret}` } }),
  );
  await Promise.all(world.waiting);
  return { status: response.status, body: (await response.json()) as any };
};
const plan = (tier: string, user = "u1") =>
  world.sql
    .prepare(
      "INSERT OR REPLACE INTO entitlements (user_id, tier, status, active, updated_at) VALUES (?, ?, 'active', 1, 0)",
    )
    .run(user, tier);

test("a due task runs once as an ordinary chat and moves to its next time", async () => {
  const { task } = await add();
  expect((await callCron("wrong")).status).toBe(401);
  expect((await callCron()).body.started).toBe(0);
  due(task.id);
  const both = await Promise.all([runDueTasks(), runDueTasks()]);
  await Promise.all(world.waiting);
  expect(both.map((r) => r.started).sort()).toEqual([0, 1]);
  expect((await callCron()).body.started).toBe(0);
  const [after] = await tasks();
  expect(after).toMatchObject({ status: "active", running: false, reason: null });
  expect(after.nextRunAt).toBeGreaterThan(Date.now());
  const messages = await getMessageViews(after.conversationId);
  expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(world.sql.prepare("SELECT title, unread FROM conversations").all()).toEqual([{ title: "News", unread: 1 }]);
});

test("a research task needs nobody to start it and stays inside its credit limit", async () => {
  research.costly = true;
  const reports: number[] = [];
  for (const creditLimit of [3, 12, 40]) {
    world.sql.exec("DELETE FROM research_runs; DELETE FROM usage_ledger; DELETE FROM tasks");
    const { task } = await add({ research: true, creditLimit, prompt: "What is new in ocean exploration?" });
    expect(task.research).toBe(true);
    due(task.id);
    expect((await callCron()).body.started).toBe(1);
    const spent = Number(world.sql.prepare("SELECT SUM(credits) AS n FROM usage_ledger").get()?.n);
    expect(spent, `limit ${creditLimit}`).toBeLessThanOrEqual(creditLimit);
    const [after] = await tasks();
    const [, answer] = await getMessageViews(after.conversationId);
    const made = answer.parts.some((part) => part.type === "artifact");
    if (made) {
      reports.push(creditLimit);
      expect(answer.parts.find((part) => part.type === "plan")).toMatchObject({ plan: { state: "started" } });
      expect(after.reason).toBeNull();
    } else expect(after.reason).toContain("credit limit");
  }
  research.costly = false;
  expect(reports).toContain(40);
  expect(reports).not.toContain(3);
});

test("a task cannot be claimed twice", async () => {
  const { task } = await add();
  due(task.id);
  const row = await requireTask("u1", task.id);
  const claims = await Promise.all([claimTask(row), claimTask(row), claimTask(row, Date.now(), true)]);
  expect(claims.filter(Boolean)).toHaveLength(1);
});

test("another person's tasks are out of reach", async () => {
  const { task } = await add();
  expect(await tasks("u2")).toEqual([]);
  expect((await change(request("PATCH", { active: false }, "u2"), of(task.id))).status).toBe(404);
  expect((await change(request("PATCH", TASK, "u2"), of(task.id))).status).toBe(404);
  expect((await runNow(request("POST", {}, "u2"), of(task.id))).status).toBe(404);
  expect((await remove(request("DELETE", undefined, "u2"), of(task.id))).status).toBe(404);
  expect(await tasks()).toHaveLength(1);
});

test("the plan limits active tasks, also after it gets smaller", async () => {
  const first = await add();
  expect((await add()).status).toBe(402);
  await change(request("PATCH", { active: false }), of(first.task.id));
  const second = await add({ title: "Second" });
  expect(second.status).toBe(201);
  expect((await change(request("PATCH", { active: true }), of(first.task.id))).status).toBe(402);
  plan("plus");
  expect((await change(request("PATCH", { active: true }), of(first.task.id))).status).toBe(200);
  world.sql.exec("DELETE FROM entitlements; UPDATE tasks SET created_at = 9 WHERE title = 'Second'");
  world.sql.exec("UPDATE tasks SET created_at = 1 WHERE title = 'News'; UPDATE tasks SET next_run_at = 1");
  expect((await callCron()).body.started).toBe(1);
  const paused = (await tasks()).find((t: any) => t.title === "Second");
  expect(paused).toMatchObject({ status: "paused", reason: expect.stringContaining("Free plan has 1 active task") });
});

test("three failures in a row pause a task and say why", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const { task } = await add();
  world.env.POLLINATIONS_BASE_URL = "http://127.0.0.1:9";
  for (const status of ["active", "active", "paused"]) {
    due(task.id);
    await callCron();
    expect((await tasks())[0].status).toBe(status);
  }
  expect((await tasks())[0].reason).toContain("Paused after 3 failures in a row");
  useMock(mock.url);
  const resumed = await change(request("PATCH", { active: true }), of(task.id));
  expect(((await resumed.json()) as any).task).toMatchObject({ status: "active", reason: null });
  vi.restoreAllMocks();
});

test("a one-time task is done after its run", async () => {
  const { task } = await add({ repeat: "once", date: "2099-01-01" });
  world.sql.exec("UPDATE tasks SET next_run_at = 1, date = '2020-01-01'");
  await callCron();
  expect((await tasks())[0]).toMatchObject({ id: task.id, status: "done", nextRunAt: null });
  expect((await change(request("PATCH", { active: true }), of(task.id))).status).toBe(400);
  const edited = await change(request("PATCH", { ...TASK, repeat: "daily" }), of(task.id));
  expect(((await edited.json()) as any).task.status).toBe("active");
});

test("running a task by hand leaves its schedule alone", async () => {
  const { task } = await add();
  const response = await runNow(request("POST", {}), of(task.id));
  expect(response.status).toBe(200);
  const { chat } = (await response.json()) as any;
  await Promise.all(world.waiting);
  expect((await tasks())[0]).toMatchObject({ conversationId: chat, nextRunAt: task.nextRunAt });
});

test("nobody is there, so a tool that asks is refused", async () => {
  world.env.LIXBLOGS_BASE_URL = mock.url;
  world.env.CONNECTOR_ENCRYPTION_KEY = "key";
  mock.posts.clear();
  const { POST: connect } = await import("@/app/api/connectors/route");
  await connect(request("POST", { kind: "blogs", token: "lix_pat_good" }), of());
  const { task } = await add({ prompt: "write a blogpost" });
  due(task.id);
  await callCron();
  expect(mock.posts.size).toBe(0);
  const [, answer] = await getMessageViews((await tasks())[0].conversationId);
  expect(answer.parts.find((p) => p.type === "tool")).toMatchObject({ state: "failed", note: "Needs your approval" });
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM approvals").get()?.n).toBe(0);
});

test("a task stays within its credit limit", async () => {
  const { task } = await add({ prompt: "draw a sun", creditLimit: 1 });
  due(task.id);
  await callCron();
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM assets").get()?.n).toBe(0);
  expect(world.sql.prepare("SELECT SUM(credits) AS n FROM usage_ledger").get()?.n).toBeLessThanOrEqual(1);
});

test("the email is sent once, and only when it was asked for", async () => {
  const sent: any[] = [];
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: any, init: any) => {
    if (String(url) !== "https://mails.test/task") return real(url, init);
    sent.push(JSON.parse(init.body));
    return new Response("{}");
  });
  Object.assign(world.env, { MAILS_TASK_URL: "https://mails.test/task", MAILS_SIGNING_SECRET: "s" });
  plan("plus");
  const [quiet, loud] = [await add(), await add({ title: "Loud", email: true })];
  due(quiet.task.id);
  due(loud.task.id);
  await callCron();
  await callCron();
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ to: "u1@example.com", variables: { task_title: "Loud" } });
  vi.unstubAllGlobals();
});

test("the agent schedules a task after the person agrees", async () => {
  for (const reply of ["no", "once"]) {
    const response = await ask(
      request("POST", { pack: "balanced", text: "schedule the news", time_zone: "Asia/Tokyo" }),
      of(),
    );
    const reader = (response.body as ReadableStream<any>).pipeThrough(new TextDecoderStream()).getReader();
    for (let answered = false; ; ) {
      const { done, value } = await reader.read();
      if (done) break;
      const line = value.split("\n").find((l: string) => l.includes('"type":"tool_asking"'));
      if (!line || answered) continue;
      answered = true;
      const { ask: question } = JSON.parse(line) as Extract<AgentEvent, { type: "tool_asking" }>;
      expect(question.text).toContain("Every weekday at 08:00 (Asia/Tokyo)");
      expect(question.always).toBe(false);
      await approve(request("POST", { answer: reply }), of(question.id));
    }
    await Promise.all(world.waiting);
    expect(await tasks()).toHaveLength(reply === "no" ? 0 : 1);
  }
});
