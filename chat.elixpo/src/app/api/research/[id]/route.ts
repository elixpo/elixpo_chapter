import { cancelPlan } from "@/lib/research/plan";
import { withUser } from "@/lib/server/http";

/** Cancels a plan that has not been started. */
export const DELETE = withUser<{ id: string }>(async (_request, user, { id }) => {
  await cancelPlan(user.id, id);
  return new Response(null, { status: 204 });
});
