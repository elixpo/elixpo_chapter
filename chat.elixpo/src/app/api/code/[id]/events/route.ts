import { codeRooms } from "@/lib/code/rooms";
import { getTurn, requireSession } from "@/lib/code/sessions";
import { HttpError, rateLimit, withUser } from "@/lib/server/http";

/**
 * Follows a turn as newline-delimited events. It opens with everything so far,
 * so a page that lost its connection just asks again.
 */
export const GET = withUser<{ id: string }>(async (request, user, { id }) => {
  await requireSession(user.id, id);
  await rateLimit(`code-follow:${user.id}`, 90, 60);
  const turn = await getTurn(new URL(request.url).searchParams.get("turn") ?? "");
  if (!turn || turn.session_id !== id) throw new HttpError(404, "That request was not found.", "not_found");
  if (turn.state === "done") throw new HttpError(410, "This request has ended.", "ended");
  const rooms = await codeRooms();
  await rooms.start(turn.id);
  const stream = await rooms.read(turn.id);
  if (!stream) throw new HttpError(503, "The request is about to start.", "starting");
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
});
