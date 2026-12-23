import { setShared } from "@/lib/chat/db";
import { json, withUser } from "@/lib/server/http";

type P = { id: string };

export const POST = withUser<P>(async (_request, user, { id }) => json({ slug: await setShared(user.id, id, true) }));

export const DELETE = withUser<P>(async (_request, user, { id }) => {
  await setShared(user.id, id, false);
  return new Response(null, { status: 204 });
});
