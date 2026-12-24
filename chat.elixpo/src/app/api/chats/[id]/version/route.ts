import { getMessageViews, requireConversation } from "@/lib/chat/db";
import { runningIn } from "@/lib/chat/rooms";
import { showPath } from "@/lib/chat/versions";
import { getDb } from "@/lib/server/env";
import { HttpError, json, readJson, text, withUser } from "@/lib/server/http";

/** Shows another version of a message, with the replies that followed it. */
export const POST = withUser<{ id: string }>(async (request, user, { id }) => {
  await requireConversation(user.id, id);
  const messageId = text((await readJson(request)).message_id, "Message", 64);
  if (await runningIn(id)) {
    throw new HttpError(409, "This chat is still answering. Wait for it to finish, or stop it.", "running");
  }
  if (!(await showPath(await getDb(), id, messageId))) {
    throw new HttpError(404, "That message does not exist.", "not_found");
  }
  return json({ messages: await getMessageViews(id) });
});
