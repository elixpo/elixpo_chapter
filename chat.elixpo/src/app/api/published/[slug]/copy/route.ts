import { copyPublished } from "@/lib/publish/store";
import { json, rateLimit, withUser } from "@/lib/server/http";

export const POST = withUser<{ slug: string }>(async (_request, user, { slug }) => {
  await rateLimit(`copy:${user.id}`, 20, 600);
  return json({ chat_id: await copyPublished(user.id, slug) }, { status: 201 });
});
