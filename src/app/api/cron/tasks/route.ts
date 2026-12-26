import { sweepTemporary } from "@/lib/chat/remove";
import { constantTimeEqual } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { errorResponse, json } from "@/lib/server/http";
import { runDueTasks } from "@/lib/tasks/run";

/** Starts the tasks that are due and deletes old temporary chats. Called every five minutes by the scheduled worker. */
export async function POST(request: Request) {
  const { CRON_SECRET } = await getEnv();
  const given = request.headers.get("authorization") ?? "";
  if (!CRON_SECRET || !constantTimeEqual(given, `Bearer ${CRON_SECRET}`)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    const { started, more } = await runDueTasks();
    const removed = await sweepTemporary().catch((error) => {
      console.error("Temporary chats were not deleted", error);
      return 0;
    });
    return json({ started, more, removed });
  } catch (error) {
    return errorResponse(error);
  }
}
