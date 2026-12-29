import { nanoid } from "nanoid";
import type { AgentEvent } from "@/lib/agent/events";
import type { Ask, ToolContext } from "@/lib/agent/tools";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";

const WAIT_MS = 5 * 60_000;
export type Answer = "once" | "always" | "no";

/**
 * Puts a question to the person and waits for the answer. The turn stays open
 * meanwhile, also when the page is closed, and the question is there again when
 * the chat is opened. Five minutes of silence count as no.
 */
export async function askPerson(
  tool: string,
  callId: string,
  ask: Ask,
  ctx: ToolContext,
  emit: (event: AgentEvent) => void,
): Promise<"yes" | "no" | "silence"> {
  const db = await getDb();
  if (ask.always) {
    const standing = await db
      .prepare("SELECT 1 FROM approvals WHERE conversation_id = ? AND user_id = ? AND tool = ? AND answer = 'always'")
      .bind(ctx.conversationId, ctx.userId, tool)
      .first();
    if (standing) return "yes";
  }
  const id = nanoid();
  const started = Date.now();
  await db
    .prepare(
      "INSERT INTO approvals (id, user_id, conversation_id, tool, can_always, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(id, ctx.userId, ctx.conversationId, tool, ask.always ? 1 : 0, started)
    .run();
  emit({ type: "tool_asking", id: callId, ask: { ...ask, id } });

  while (Date.now() - started < WAIT_MS && !ctx.signal.aborted) {
    await new Promise((resolve) => setTimeout(resolve, Date.now() - started < 30_000 ? 700 : 2000));
    if (ctx.signal.aborted) break;
    const row = await db
      .prepare("SELECT answer FROM approvals WHERE id = ?")
      .bind(id)
      .first<{ answer: Answer | null }>();
    if (!row) return "no";
    if (row.answer) {
      if (row.answer === "no") return "no";
      emit({ type: "tool_allowed", id: callId });
      return "yes";
    }
  }
  // Answers that come later must not count.
  await db.prepare("UPDATE approvals SET answer = 'no' WHERE id = ? AND answer IS NULL").bind(id).run();
  ctx.signal.throwIfAborted();
  return "silence";
}

export async function answerQuestion(userId: string, id: string, answer: Answer): Promise<void> {
  const { meta } = await (await getDb())
    .prepare(
      `UPDATE approvals SET answer = CASE WHEN ?1 = 'always' AND can_always = 0 THEN 'once' ELSE ?1 END
       WHERE id = ?2 AND user_id = ?3 AND answer IS NULL`,
    )
    .bind(answer, id, userId)
    .run();
  if (!meta.changes) throw new HttpError(409, "This question was already answered or has expired.", "expired");
}
