import { stopTurn } from "@/lib/chat/rooms";
import { withUser } from "@/lib/server/http";

export const POST = withUser<{ id: string }>(async (_request, user, { id }) => {
  await stopTurn(user.id, id);
  return new Response(null, { status: 204 });
});
