import { beginTurn, readTurn } from "@/lib/chat/rooms";
import { isEffort, isFocus, isPackId } from "@/lib/models/packs";
import { HttpError, rateLimit, readJson, text, withUser } from "@/lib/server/http";
import { isTimeZone } from "@/lib/tasks/schedule";

export const POST = withUser(async (request, user) => {
  await rateLimit(`chat:${user.id}`, 20, 60);
  const body = await readJson<Record<string, unknown>>(request);
  if (!isPackId(body.pack)) throw new HttpError(400, "Choose a model pack.", "bad_request");
  const ids = (value: unknown) =>
    Array.isArray(value) ? value.filter((id): id is string => typeof id === "string").slice(0, 10) : [];
  const attachments = ids(body.attachments);
  const regenerate = body.regenerate === true;
  const research = body.research as Record<string, unknown> | undefined;
  const { runId } = await beginTurn(user, {
    pack: body.pack,
    model: text(body.model, "Model", 120, false) || undefined,
    effort: isEffort(body.effort) ? body.effort : undefined,
    focus: isFocus(body.focus) ? body.focus : undefined,
    text: text(body.text, "Message", 60_000, !attachments.length && !regenerate && !research),
    attachments,
    conversationId: text(body.conversation_id, "Chat", 64, regenerate || Boolean(research)) || undefined,
    projectId: text(body.project_id, "Project", 64, false) || undefined,
    editMessageId: text(body.edit_message_id, "Message id", 64, false) || undefined,
    regenerate,
    research: research && {
      id: text(research.id, "Plan", 64),
      questions: research.questions,
      answer: text(research.answer, "Answer", 1000, false),
    },
    skill: text(body.skill, "Skill", 80, false) || undefined,
    temporary: body.temporary === true,
    uploads: ids(body.uploads),
    timeZone: isTimeZone(body.time_zone) ? body.time_zone : undefined,
  });
  return readTurn(user.id, runId);
});
