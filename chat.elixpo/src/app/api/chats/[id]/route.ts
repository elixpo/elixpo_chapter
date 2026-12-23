import {
  type Conversation,
  deleteConversation,
  getMessages,
  messageView,
  requireConversation,
  updateConversation,
} from "@/lib/chat/db";
import { json, readJson, text, withUser } from "@/lib/server/http";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) => {
  const chat = await requireConversation(user.id, id);
  return json({ chat, messages: (await getMessages(id)).map(messageView) });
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
  await deleteConversation(user.id, id);
  return new Response(null, { status: 204 });
});
