import { getPlan } from "@/lib/billing/usage";
import { startSoon } from "@/lib/code/rooms";
import { addTurn, checkChoice, checkRoom, requireOn, requireSession } from "@/lib/code/sessions";
import { ended } from "@/lib/code/turn";
import { json, rateLimit, readJson, text, withUser } from "@/lib/server/http";

/** Adds a request to a session. Its events come from /events. */
export const POST = withUser<{ id: string }>(async (request, user, { id }) => {
  await requireOn();
  const session = await requireSession(user.id, id);
  await rateLimit(`code:${user.id}`, 20, 60);
  const raw = await readJson(request);
  const task = text(raw.text, "A request", 20_000);
  if (session.state === "ended") throw ended();
  const plan = await getPlan(user.id);
  const choice = checkChoice(plan, raw);
  await checkRoom(user.id, plan, false);
  const turn = await addTurn(session, task, choice);
  await startSoon(turn);
  return json({ turn }, { status: 201 });
});
