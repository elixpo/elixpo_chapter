import { getPlan } from "@/lib/billing/usage";
import { json, rateLimit, readJson, withUser } from "@/lib/server/http";
import { canSendTaskReady } from "@/lib/server/mail";
import { checkTask, createTask, listTasks } from "@/lib/tasks/store";

export const GET = withUser(async (_request, user) => {
  const [tasks, plan, email] = await Promise.all([listTasks(user.id), getPlan(user.id), canSendTaskReady()]);
  return json({ tasks, plan: { name: plan.name, tasks: plan.tasks }, email });
});

export const POST = withUser(async (request, user) => {
  await rateLimit(`tasks:${user.id}`, 30, 60);
  const plan = await getPlan(user.id);
  return json({ task: await createTask(user.id, plan, checkTask(await readJson(request), plan)) }, { status: 201 });
});
