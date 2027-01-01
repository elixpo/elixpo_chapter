import { startSoon } from "@/lib/code/rooms";
import { listTurns, requireSession } from "@/lib/code/sessions";
import { stopTurn } from "@/lib/code/turn";
import { withUser } from "@/lib/server/http";

export const POST = withUser<{ id: string }>(async (_request, user, { id }) => {
  await requireSession(user.id, id);
  const turn = (await listTurns(id)).find((item) => item.state !== "done");
  if (turn) {
    await stopTurn(turn);
    // Whoever follows it sees the end and tidies up.
    await startSoon(turn.id);
  }
  return new Response(null, { status: 202 });
});
