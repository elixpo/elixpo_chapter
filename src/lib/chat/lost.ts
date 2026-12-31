// Imported by the Worker entry too, so it takes the database and uses no "@/" paths.
import { type AgentEvent, applyEvent, type Part, partsToText } from "../agent/events";
import type { AcceptedRun } from "../research/plan";
import { endResearch } from "../research/settle";
import { showPath } from "./versions";

/** What a turn was asked to do. Kept with its run, without the message itself. */
export interface RunRequest {
  /** Id the answer is saved under. */
  answerId: string;
  /** The message being answered. */
  questionId: string;
  effort?: string;
  focus?: string;
  model?: string;
  /** The research plan this turn carries out. */
  research?: AcceptedRun;
  timeZone?: string;
  /** Write a title from the question. */
  title?: boolean;
  /** Set for a scheduled task: nobody is there to answer a question. */
  unattended?: boolean;
  creditLimit?: number;
}

/** A tool that was still running when the turn ended did not finish. */
export const settleParts = (parts: Part[]): Part[] =>
  parts.map((part) =>
    part.type === "tool" && (part.state === "running" || part.state === "asking")
      ? { ...part, state: "failed", note: "Stopped", ask: undefined }
      : part,
  );

/**
 * Closes a turn whose work died: a deploy, a crash or a restart. The run is
 * marked failed, what was written so far is kept, and the events that readers
 * still need are returned.
 */
export async function closeLost(
  db: D1Database,
  runId: string,
  lines: string[],
  reason = "The answer was interrupted. Try again.",
): Promise<string[]> {
  const run = await db
    .prepare("SELECT conversation_id, model, request FROM runs WHERE id = ?")
    .bind(runId)
    .first<{ conversation_id: string; model: string; request: string | null }>();
  const request: Partial<RunRequest> = JSON.parse(run?.request ?? "{}");
  const now = Date.now();
  // Only one caller gets to do the rest.
  const { meta } = await db
    .prepare("UPDATE runs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'running'")
    .bind(reason, now, runId)
    .run();
  if (run && meta.changes) {
    const parts = settleParts(lines.map((line) => JSON.parse(line) as AgentEvent).reduce(applyEvent, [] as Part[]));
    await endResearch(db, runId, parts.some((part) => part.type === "artifact") ? "done" : "failed");
    if (parts.length && request.answerId) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO messages (id, conversation_id, role, content, model, parts, status, created_at, parent_id)
           VALUES (?, ?, 'assistant', ?, ?, ?, 'failed', ?, ?)`,
        )
        .bind(
          request.answerId,
          run.conversation_id,
          partsToText(parts),
          run.model,
          JSON.stringify(parts),
          now,
          request.questionId ?? null,
        )
        .run();
    } else if (request.questionId) await showPath(db, run.conversation_id, request.questionId);
    await db.prepare("UPDATE conversations SET unread = 1 WHERE id = ?").bind(run.conversation_id).run();
  }
  const events: AgentEvent[] = [
    { type: "failed", reason, code: "failed" },
    { type: "result", message_id: request.answerId ?? "", finish_reason: "failed" },
  ];
  return events.map((event) => JSON.stringify(event));
}
