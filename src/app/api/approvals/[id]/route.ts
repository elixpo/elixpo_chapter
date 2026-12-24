import { type Answer, answerQuestion } from "@/lib/connectors/approvals";
import { HttpError, json, readJson, withUser } from "@/lib/server/http";

export const POST = withUser<{ id: string }>(async (request, user, { id }) => {
  const { answer } = await readJson(request);
  if (!["once", "always", "no"].includes(String(answer))) throw new HttpError(400, "Choose an answer.", "bad_request");
  await answerQuestion(user.id, id, answer as Answer);
  return json({ ok: true });
});
