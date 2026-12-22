import { makeSpeech } from "@/lib/agent/media";
import { getPlan } from "@/lib/billing/usage";
import { json, rateLimit, readJson, text, withUser } from "@/lib/server/http";
import { assetRef } from "@/lib/server/storage";

/** Reads a chat reply aloud. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`speech:${user.id}`, 20, 60);
  const body = await readJson(request);
  const { row } = await makeSpeech(
    { userId: user.id, plan: await getPlan(user.id), signal: request.signal },
    { text: text(body.text, "Text", 4000) },
  );
  return json({ asset: assetRef(row) });
});
