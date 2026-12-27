import { getDb } from "@/lib/server/env";
import { withUser } from "@/lib/server/http";

export const DELETE = withUser<{ id: string }>(async (_request, user, { id }) => {
  await (await getDb()).prepare("DELETE FROM memories WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  return new Response(null, { status: 204 });
});
