import { getPlan } from "@/lib/billing/usage";
import { json, rateLimit, readJson, withUser } from "@/lib/server/http";
import { checkTask, deleteTask, editTask, setTaskActive } from "@/lib/tasks/store";

type P = { id: string };

/** `{ active }` pauses or resumes the task. Anything else is the whole task with its new settings. */
export const PATCH = withUser<P>(async (request, user, { id }) => {
  await rateLimit(`tasks:${user.id}`, 30, 60);
  const body = await readJson(request);
  const plan = await getPlan(user.id);
  const task =
    typeof body.active === "boolean"
      ? await setTaskActive(user.id, id, plan, body.active)
      : await editTask(user.id, id, plan, checkTask(body, plan));
  return json({ task });
});

export const DELETE = withUser<P>(async (_request, user, { id }) => {
  await deleteTask(user.id, id);
  return new Response(null, { status: 204 });
});
