import { requireSession } from "@/lib/code/sessions";
import { json, withUser } from "@/lib/server/http";

export const GET = withUser<{ id: string }>(async (_request, user, { id }) => {
  const { patch, patch_cut: cut } = await requireSession(user.id, id);
  return json({ patch, cut: cut === 1 });
});
