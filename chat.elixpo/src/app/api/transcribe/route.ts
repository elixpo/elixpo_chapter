import { transcribe, withFallback } from "@/lib/agent/pollinations";
import { getPlan, recordUsage, requireCredits } from "@/lib/billing/usage";
import { modelsForTask } from "@/lib/models/registry";
import { HttpError, json, rateLimit, withUser } from "@/lib/server/http";
import { checkUpload } from "@/lib/server/uploads";

/** Dictation: turns a recording from the composer into text. Nothing is stored. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`transcribe:${user.id}`, 20, 60);
  await requireCredits(user.id, await getPlan(user.id));
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File)) throw new HttpError(400, "No recording was sent.", "bad_request");
  checkUpload(file.name, file.type, new Uint8Array(await file.arrayBuffer()));
  const seconds = Math.min(600, Math.max(1, Number(form.get("seconds")) || file.size / 4000));
  const { model, value } = await withFallback(await modelsForTask("transcription"), (m) => transcribe(m, file));
  await recordUsage({ userId: user.id, kind: "transcription", model, usage: { seconds } });
  return json({ text: value });
});
