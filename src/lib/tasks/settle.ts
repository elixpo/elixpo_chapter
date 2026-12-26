import { getDb } from "@/lib/server/env";
import { sendTaskReady } from "@/lib/server/mail";
import type { TaskRow } from "./store";

/** Failures in a row before a task is paused. */
const MAX_FAILURES = 3;

export interface Outcome {
  status: "completed" | "failed" | "cancelled";
  error?: string | null;
  conversationId?: string | null;
}

/** Writes down how a run ended. Only the first caller for a run changes anything or sends the email. */
export async function settle(runId: string, outcome: Outcome): Promise<void> {
  const db = await getDb();
  const task = await db.prepare("SELECT * FROM tasks WHERE running_run = ?").bind(runId).first<TaskRow>();
  if (!task) return;
  const failed = outcome.status === "failed";
  const failures = failed ? task.failures + 1 : outcome.status === "completed" ? 0 : task.failures;
  const problem = outcome.error ?? "The task did not finish.";
  const finished = task.repeat === "once" && task.status === "active" && task.next_run_at === null;
  const pause = failed && task.status === "active" && (finished || failures >= MAX_FAILURES);
  const status = pause ? "paused" : finished ? "done" : task.status;
  const reason = !failed
    ? null
    : pause && !finished
      ? `Paused after ${MAX_FAILURES} failures in a row. The last one: ${problem}`
      : problem;
  const { meta } = await db
    .prepare(
      `UPDATE tasks SET running_run = NULL, failures = ?, status = ?, reason = ?, updated_at = ?
        WHERE id = ? AND running_run = ?`,
    )
    .bind(failures, status, reason, Date.now(), task.id, runId)
    .run();
  if (!meta.changes || outcome.status !== "completed" || !task.email || !outcome.conversationId) return;
  const user = await db
    .prepare("SELECT email, display_name FROM users WHERE id = ?")
    .bind(task.user_id)
    .first<{ email: string; display_name: string | null }>();
  if (!user) return;
  await sendTaskReady({
    to: user.email,
    name: user.display_name || user.email.split("@")[0],
    title: task.title,
    chatId: outcome.conversationId,
    runId,
  });
}

/** Called when a turn ends, and by the cron route for runs whose end was missed. */
export async function settleRun(runId: string): Promise<void> {
  const run = await (await getDb())
    .prepare("SELECT status, error, conversation_id FROM runs WHERE id = ?")
    .bind(runId)
    .first<{ status: "running" | Outcome["status"]; error: string | null; conversation_id: string }>();
  if (!run) return settle(runId, { status: "cancelled" });
  if (run.status === "running") return;
  await settle(runId, { status: run.status, error: run.error, conversationId: run.conversation_id });
}
