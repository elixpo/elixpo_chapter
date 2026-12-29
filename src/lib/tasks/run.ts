import { nanoid } from "nanoid";
import type { SessionUser } from "@/lib/auth/session";
import { getPlan } from "@/lib/billing/usage";
import { beginTurn } from "@/lib/chat/rooms";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { nextRun } from "./schedule";
import { settle, settleRun } from "./settle";
import { planLimitMessage, requireTask, scheduleOf, type TaskRow } from "./store";

/** Tasks started in one call of the cron route. */
const BATCH = 60;
/** A run that never got going, for example because the Worker stopped in between. */
const LOST_MS = 10 * 60_000;

/**
 * Takes a task for one run and moves it to its next time. The update only fits
 * the row as it was read, so of two callers one gets it. Returns the run's id.
 */
export async function claimTask(task: TaskRow, now = Date.now(), byHand = false): Promise<string | null> {
  const runId = nanoid();
  const { meta } = await (await getDb())
    .prepare(
      `UPDATE tasks SET running_run = ?1, last_run_at = ?2, next_run_at = ?3
        WHERE id = ?4 AND running_run IS NULL AND next_run_at IS ?5 AND (?6 OR status = 'active')`,
    )
    // Running a task by hand leaves its next time alone.
    .bind(
      runId,
      now,
      byHand ? task.next_run_at : nextRun(scheduleOf(task), now),
      task.id,
      task.next_run_at,
      byHand ? 1 : 0,
    )
    .run();
  return meta.changes ? runId : null;
}

/** Starts a claimed run as an ordinary chat. What cannot start counts as a failure. */
async function startRun(task: TaskRow, runId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .prepare("SELECT id, email, username, display_name, avatar_url FROM users WHERE id = ?")
    .bind(task.user_id)
    .first<{ id: string; email: string; username: string | null; display_name: string; avatar_url: string | null }>();
  if (!row) return null;
  const user: SessionUser = {
    id: row.id,
    email: row.email,
    username: row.username,
    displayName: row.display_name || row.email.split("@")[0],
    avatarUrl: row.avatar_url,
  };
  try {
    const plan = await getPlan(user.id);
    const { conversationId } = await beginTurn(user, {
      runId,
      title: task.title,
      text: task.prompt,
      attachments: [],
      // After a plan ends, its pack is no longer there.
      pack: plan.packs.includes(task.pack) ? task.pack : "balanced",
      focus: task.research ? "research" : undefined,
      timeZone: task.zone,
      unattended: true,
      creditLimit: task.credit_limit,
    });
    await db.prepare("UPDATE tasks SET conversation_id = ? WHERE id = ?").bind(conversationId, task.id).run();
    return conversationId;
  } catch (error) {
    if (!(error instanceof HttpError)) console.error("A task did not start", error);
    const reason = error instanceof HttpError ? error.message : "The task could not start.";
    await settle(runId, { status: "failed", error: reason });
    return null;
  }
}

/** Closes finished runs, then starts what is due. `more` says there is work left for another call. */
export async function runDueTasks(now = Date.now()): Promise<{ started: number; more: boolean }> {
  const db = await getDb();
  const open = await db
    .prepare(
      `SELECT t.running_run AS id FROM tasks t LEFT JOIN runs r ON r.id = t.running_run
        WHERE t.running_run IS NOT NULL AND (r.status != 'running' OR (r.id IS NULL AND t.last_run_at < ?)) LIMIT 100`,
    )
    .bind(now - LOST_MS)
    .all<{ id: string }>();
  for (const { id } of open.results) await settleRun(id);

  const { results: due } = await db
    .prepare(
      `SELECT * FROM tasks WHERE status = 'active' AND next_run_at <= ? AND running_run IS NULL
        ORDER BY next_run_at LIMIT ?`,
    )
    .bind(now, BATCH)
    .all<TaskRow>();
  let started = 0;
  const queue = [...due];
  const worker = async () => {
    for (let task = queue.shift(); task; task = queue.shift()) {
      if (await overPlan(task)) continue;
      const runId = await claimTask(task, now);
      if (runId && (await startRun(task, runId))) started++;
    }
  };
  // One person's broken task must not hold up the others.
  await Promise.all(
    Array.from({ length: 5 }, () => worker().catch((error) => console.error("A task could not be run", error))),
  );
  return { started, more: due.length === BATCH };
}

/** After a plan gets smaller, the oldest tasks stay and the rest are paused with the reason. */
async function overPlan(task: TaskRow): Promise<boolean> {
  const db = await getDb();
  const plan = await getPlan(task.user_id);
  const before = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM tasks WHERE user_id = ?1 AND status = 'active'
         AND (created_at < ?2 OR (created_at = ?2 AND id < ?3))`,
    )
    .bind(task.user_id, task.created_at, task.id)
    .first<{ n: number }>();
  if ((before?.n ?? 0) < plan.tasks) return false;
  await db
    .prepare("UPDATE tasks SET status = 'paused', reason = ? WHERE id = ?")
    .bind(planLimitMessage(plan), task.id)
    .run();
  return true;
}

/** Runs a task now, whatever its schedule or state. Returns the chat it writes to. */
export async function runTaskNow(userId: string, id: string): Promise<string> {
  const task = await requireTask(userId, id);
  const runId = await claimTask(task, Date.now(), true);
  if (!runId) throw new HttpError(409, "This task is running now.", "running");
  const chat = await startRun(task, runId);
  if (!chat) throw new HttpError(409, (await requireTask(userId, id)).reason ?? "The task could not start.", "failed");
  return chat;
}
