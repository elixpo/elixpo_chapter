import { startTurn } from "@/lib/chat/turn";
import { isPackId } from "@/lib/models/packs";
import { HttpError, rateLimit, readJson, text, withUser } from "@/lib/server/http";

export const POST = withUser(async (request, user) => {
  await rateLimit(`chat:${user.id}`, 20, 60);
  const body = await readJson<Record<string, unknown>>(request);
  if (!isPackId(body.pack)) throw new HttpError(400, "Choose a model pack.", "bad_request");
  const attachments = Array.isArray(body.attachments)
    ? body.attachments.filter((id): id is string => typeof id === "string").slice(0, 10)
    : [];
  const regenerate = body.regenerate === true;
  return startTurn(user, {
    pack: body.pack,
    text: text(body.text, "Message", 60_000, !attachments.length && !regenerate),
    attachments,
    conversationId: text(body.conversation_id, "Chat", 64, regenerate) || undefined,
    projectId: text(body.project_id, "Project", 64, false) || undefined,
    editMessageId: text(body.edit_message_id, "Message id", 64, false) || undefined,
    regenerate,
  });
});
