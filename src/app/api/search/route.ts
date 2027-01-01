import { searchMessages } from "@/lib/chat/db";
import { json, withUser } from "@/lib/server/http";

export const GET = withUser(async (request, user) => {
  const query = new URL(request.url).searchParams.get("q")?.slice(0, 200) ?? "";
  return json({ results: await searchMessages(user.id, query) });
});
