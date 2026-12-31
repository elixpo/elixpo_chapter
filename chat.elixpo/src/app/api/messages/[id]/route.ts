import { rateMessage } from "@/lib/chat/db";
import { HttpError, readJson, withUser } from "@/lib/server/http";

export const PATCH = withUser<{ id: string }>(async (request, user, { id }) => {
  const { rating } = await readJson<{ rating: number }>(request);
  if (rating !== -1 && rating !== 0 && rating !== 1) throw new HttpError(400, "Rating must be -1, 0 or 1.");
  await rateMessage(user.id, id, rating);
  return new Response(null, { status: 204 });
});
