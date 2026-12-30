// Imported by the Worker entry too, so it takes the database and uses no "@/" paths.
import type { Part, ResearchPlan } from "../agent/events";

/** Changes the card in the saved messages, in every version and branch that shows it. */
export async function changeCard(db: D1Database, userId: string, id: string, change: Partial<ResearchPlan>) {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.parts FROM messages m JOIN conversations c ON c.id = m.conversation_id
        WHERE c.user_id = ? AND instr(m.parts, ?) > 0`,
    )
    .bind(userId, `"plan":{"id":"${id}"`)
    .all<{ id: string; parts: string }>();
  for (const row of results) {
    const parts = (JSON.parse(row.parts) as Part[]).map((part) =>
      part.type === "plan" && part.plan.id === id ? { ...part, plan: { ...part.plan, ...change } } : part,
    );
    await db.prepare("UPDATE messages SET parts = ? WHERE id = ?").bind(JSON.stringify(parts), row.id).run();
  }
}

/**
 * Writes down how the research of a turn ended. One that produced nothing can be
 * started again and does not count for the day. Does nothing the second time.
 */
export async function endResearch(db: D1Database, runId: string, status: "done" | "stopped" | "failed") {
  const failed = status === "failed";
  const row = await db
    .prepare(
      `UPDATE research_runs SET status = ?1, run_id = NULL, day = CASE WHEN ?2 THEN NULL ELSE day END,
         spent = spent + (SELECT COALESCE(SUM(credits), 0) FROM usage_ledger WHERE run_id = ?3)
        WHERE run_id = ?3 AND status = 'running' RETURNING id, user_id`,
    )
    .bind(failed ? "planned" : status, failed ? 1 : 0, runId)
    .first<{ id: string; user_id: string }>();
  if (row && failed) await changeCard(db, row.user_id, row.id, { state: "waiting" });
}
