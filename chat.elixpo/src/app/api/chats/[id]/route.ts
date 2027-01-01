import { branchOrigin } from "@/lib/chat/branch";
import { type Conversation, getMessageViews, requireConversation, updateConversation } from "@/lib/chat/db";
import { removeChat } from "@/lib/chat/remove";
import { runningIn } from "@/lib/chat/rooms";
import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) => {
  const chat = await requireConversation(user.id, id);
  // Asked first: a turn that ends in between is then followed once more, not missed.
  const run = await runningIn(id);
  const [messages, origin] = await Promise.all([getMessageViews(id), branchOrigin(chat)]);
  if (chat.unread) await (await getDb()).prepare("UPDATE conversations SET unread = 0 WHERE id = ?").bind(id).run();
  return json({ chat, messages, run, origin });
});

export const PATCH = withUser<P>(async (request, user, { id }) => {
  const body = await readJson(request);
  const change: Partial<Conversation> = {};
  if ("title" in body) change.title = text(body.title, "Title", 120);
  if ("pinned" in body) change.is_pinned = body.pinned ? 1 : 0;
  if ("archived" in body) change.is_archived = body.archived ? 1 : 0;
  if ("project_id" in body) change.project_id = text(body.project_id, "Project", 64, false) || null;
  return json({ chat: await updateConversation(user.id, id, change) });
});

export const DELETE = withUser<P>(async (_request, user, { id }) => {
  await removeChat(user.id, id);
  return new Response(null, { status: 204 });
});
