import { nanoid } from "nanoid";
import type { Plan } from "@/lib/billing/plans";
import { isPackId, type PackId } from "@/lib/models/packs";
import { getDb } from "@/lib/server/env";
import { HttpError, text } from "@/lib/server/http";
import { nextRun, type Schedule, scheduleProblem } from "./schedule";

export interface TaskRow {
  id: string;
  user_id: string;
  title: string;
  prompt: string;
  pack: PackId;
  repeat: Schedule["repeat"];
  time: string;
  zone: string;
  date: string | null;
  days: string;
  month_day: number | null;
  credit_limit: number;
  email: number;
  research: number;
  status: "active" | "paused" | "done";
  reason: string | null;
  failures: number;
  next_run_at: number | null;
  running_run: string | null;
  last_run_at: number | null;
  conversation_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface TaskInput extends Schedule {
  title: string;
  prompt: string;
  pack: PackId;
  creditLimit: number;
  email: boolean;
  /** Write a research report instead of an ordinary answer. */
  research: boolean;
}

/** What the Tasks page works with. */
export interface TaskView extends TaskInput {
  id: string;
  status: TaskRow["status"];
  reason: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  running: boolean;
  conversationId: string | null;
}

export const DEFAULT_CREDIT_LIMIT = 15;
export const MAX_CREDIT_LIMIT = 500;
/** Counts paused and finished ones too. */
const MAX_STORED = 100;

export const scheduleOf = (row: TaskRow): Schedule => ({
  repeat: row.repeat,
  time: row.time,
  zone: row.zone,
  date: row.date,
  days: [...row.days].map(Number),
  monthDay: row.month_day,
});

export const taskView = (row: TaskRow): TaskView => ({
  ...scheduleOf(row),
  id: row.id,
  title: row.title,
  prompt: row.prompt,
  pack: row.pack,
  creditLimit: row.credit_limit,
  email: Boolean(row.email),
  research: Boolean(row.research),
  status: row.status,
  reason: row.reason,
  nextRunAt: row.status === "active" ? row.next_run_at : null,
  lastRunAt: row.last_run_at,
  running: Boolean(row.running_run),
  conversationId: row.conversation_id,
});

const bad = (message: string) => new HttpError(400, message, "bad_request");

/** Checks a task from the page or the agent. Fields that do not belong to its kind of schedule are dropped. */
export function checkTask(input: Record<string, unknown>, plan: Plan): TaskInput {
  const { repeat } = input as { repeat: Schedule["repeat"] };
  const schedule: Schedule = {
    repeat,
    time: typeof input.time === "string" ? input.time : "",
    zone: typeof input.zone === "string" ? input.zone : "",
    date: repeat === "once" && typeof input.date === "string" ? input.date : null,
    days:
      repeat === "weekly" && Array.isArray(input.days) ? [...new Set(input.days as number[])].slice(0, 7).sort() : [],
    monthDay: repeat === "monthly" ? Number(input.monthDay) : null,
  };
  const problem = scheduleProblem(schedule);
  if (problem) throw bad(problem);
  if (nextRun(schedule) === null) throw bad("Choose a time that has not passed.");
  const pack = input.pack ?? "balanced";
  if (!isPackId(pack)) throw bad("Choose a model pack.");
  if (!plan.packs.includes(pack)) throw new HttpError(402, "That pack needs a higher plan.", "upgrade_required");
  const creditLimit = Number(input.creditLimit ?? DEFAULT_CREDIT_LIMIT);
  if (!Number.isInteger(creditLimit) || creditLimit < 1 || creditLimit > MAX_CREDIT_LIMIT) {
    throw bad(`Set a limit from 1 to ${MAX_CREDIT_LIMIT} credits.`);
  }
  return {
    ...schedule,
    title: text(input.title, "Name", 80),
    prompt: text(input.prompt, "Instructions", 8000),
    pack,
    creditLimit,
    email: input.email === true,
    research: input.research === true,
  };
}

export async function requireTask(userId: string, id: string): Promise<TaskRow> {
  const row = await (await getDb())
    .prepare("SELECT * FROM tasks WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<TaskRow>();
  if (!row) throw new HttpError(404, "That task does not exist.", "not_found");
  return row;
}

export async function listTasks(userId: string): Promise<TaskView[]> {
  const { results } = await (await getDb())
    .prepare(
      `SELECT * FROM tasks WHERE user_id = ?
        ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, next_run_at, created_at DESC`,
    )
    .bind(userId)
    .all<TaskRow>();
  return results.map(taskView);
}

export const planLimitMessage = (plan: Plan) =>
  `The ${plan.name} plan has ${plan.tasks} active ${plan.tasks === 1 ? "task" : "tasks"}. Pause one, or choose a higher plan.`;
const planLimit = (plan: Plan) => new HttpError(402, planLimitMessage(plan), "upgrade_required");

/** Fails when the plan has no room for one more. The insert checks again, so this is only the early answer. */
export async function requireTaskRoom(userId: string, plan: Plan): Promise<void> {
  const row = await (await getDb())
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id = ? AND status = 'active'")
    .bind(userId)
    .first<{ n: number }>();
  if ((row?.n ?? 0) >= plan.tasks) throw planLimit(plan);
}

export async function createTask(userId: string, plan: Plan, input: TaskInput): Promise<TaskView> {
  const db = await getDb();
  const id = nanoid(12);
  const now = Date.now();
  const stored = await db
    .prepare("SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?")
    .bind(userId)
    .first<{ n: number }>();
  if ((stored?.n ?? 0) >= MAX_STORED) throw bad(`You have ${MAX_STORED} tasks. Delete one first.`);
  // Counted in the same statement, so two requests cannot both take the last place.
  const { meta } = await db
    .prepare(
      `INSERT INTO tasks (id, user_id, title, prompt, pack, repeat, time, zone, date, days, month_day, credit_limit,
         email, next_run_at, created_at, updated_at, research)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?15, ?17
        WHERE (SELECT COUNT(*) FROM tasks WHERE user_id = ?2 AND status = 'active') < ?16`,
    )
    .bind(
      id,
      userId,
      input.title,
      input.prompt,
      input.pack,
      input.repeat,
      input.time,
      input.zone,
      input.date ?? null,
      (input.days ?? []).join(""),
      input.monthDay ?? null,
      input.creditLimit,
      input.email ? 1 : 0,
      nextRun(input),
      now,
      plan.tasks,
      input.research ? 1 : 0,
    )
    .run();
  if (!meta.changes) throw planLimit(plan);
  return taskView(await requireTask(userId, id));
}

/** Saves new settings. A finished one-time task with a new date is active again, so it needs room too. */
export async function editTask(userId: string, id: string, plan: Plan, input: TaskInput): Promise<TaskView> {
  const current = await requireTask(userId, id);
  await (await getDb())
    .prepare(
      `UPDATE tasks SET title = ?, prompt = ?, pack = ?, repeat = ?, time = ?, zone = ?, date = ?, days = ?,
         month_day = ?, credit_limit = ?, email = ?, research = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
    )
    .bind(
      input.title,
      input.prompt,
      input.pack,
      input.repeat,
      input.time,
      input.zone,
      input.date ?? null,
      (input.days ?? []).join(""),
      input.monthDay ?? null,
      input.creditLimit,
      input.email ? 1 : 0,
      input.research ? 1 : 0,
      nextRun(input),
      Date.now(),
      id,
    )
    .run();
  if (current.status === "done") return setTaskActive(userId, id, plan, true);
  return taskView(await requireTask(userId, id));
}

export async function setTaskActive(userId: string, id: string, plan: Plan, active: boolean): Promise<TaskView> {
  const task = await requireTask(userId, id);
  const db = await getDb();
  if (!active) {
    await db
      .prepare("UPDATE tasks SET status = 'paused', reason = NULL, updated_at = ? WHERE id = ? AND status = 'active'")
      .bind(Date.now(), id)
      .run();
  } else if (task.status !== "active") {
    const next = nextRun(scheduleOf(task));
    if (next === null) throw bad("The date of this task has passed. Edit it to choose another.");
    const { meta } = await db
      .prepare(
        `UPDATE tasks SET status = 'active', reason = NULL, failures = 0, next_run_at = ?1, updated_at = ?2
          WHERE id = ?3 AND (SELECT COUNT(*) FROM tasks WHERE user_id = ?4 AND status = 'active') < ?5`,
      )
      .bind(next, Date.now(), id, userId, plan.tasks)
      .run();
    if (!meta.changes) throw planLimit(plan);
  }
  return taskView(await requireTask(userId, id));
}

/** The chats it made are kept. */
export async function deleteTask(userId: string, id: string): Promise<void> {
  await requireTask(userId, id);
  await (await getDb()).prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
}
