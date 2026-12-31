import { readTurn } from "@/lib/chat/rooms";
import { withUser } from "@/lib/server/http";

/** The events of a turn from number `from` on, and the rest as they come. */
export const GET = withUser<{ id: string }>(async (request, user, { id }) => {
  const from = Math.max(0, Math.trunc(Number(new URL(request.url).searchParams.get("from")) || 0));
  return readTurn(user.id, id, from);
});
