import { branchChat } from "@/lib/chat/branch";
import { json, readJson, text, withUser } from "@/lib/server/http";

/** Copies the messages up to one of them into a new chat. */
export const POST = withUser<{ id: string }>(async (request, user, { id }) => {
  const { message_id } = await readJson(request);
  return json({ chat: await branchChat(user.id, id, text(message_id, "Message", 64)) }, { status: 201 });
});
