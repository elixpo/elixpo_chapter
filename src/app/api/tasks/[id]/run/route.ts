import { json, rateLimit, withUser } from "@/lib/server/http";
import { runTaskNow } from "@/lib/tasks/run";

/** Runs a task now and says which chat it writes to. */
export const POST = withUser<{ id: string }>(async (_request, user, { id }) => {
  await rateLimit(`chat:${user.id}`, 20, 60);
  return json({ chat: await runTaskNow(user.id, id) });
});
