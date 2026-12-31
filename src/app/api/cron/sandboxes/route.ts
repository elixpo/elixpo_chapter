import { driveTurns } from "@/lib/code/turn";
import { sandboxesOn } from "@/lib/sandbox/client";
import { sweepSandboxes } from "@/lib/sandbox/lifecycle";
import { constantTimeEqual } from "@/lib/server/crypto";
import { getDb, getEnv } from "@/lib/server/env";
import { errorResponse, json } from "@/lib/server/http";

/** Finishes code turns nobody follows and removes sandboxes left behind. Called by the scheduled worker. */
export async function POST(request: Request) {
  const { CRON_SECRET } = await getEnv();
  const given = request.headers.get("authorization") ?? "";
  if (!CRON_SECRET || !constantTimeEqual(given, `Bearer ${CRON_SECRET}`)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }
  if (!(await sandboxesOn())) return json({ off: true });
  try {
    const turns = await driveTurns();
    const { removed, ended } = await sweepSandboxes();
    const db = await getDb();
    await db.batch([
      db
        .prepare("UPDATE code_sessions SET state = 'ended' WHERE id IN (SELECT value FROM json_each(?))")
        .bind(JSON.stringify(ended)),
      db.prepare("DELETE FROM gateway_tokens WHERE expires_at < ?").bind(Date.now() - 86_400_000),
    ]);
    return json({ turns, removed, ended: ended.length });
  } catch (error) {
    return errorResponse(error);
  }
}
