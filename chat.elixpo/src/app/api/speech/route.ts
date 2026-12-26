import { makeSpeech } from "@/lib/agent/media";
import { getPlan } from "@/lib/billing/usage";
import { getDb } from "@/lib/server/env";
import { json, rateLimit, readJson, text, withUser } from "@/lib/server/http";
import { assetRef } from "@/lib/server/storage";

/** Reads a chat reply aloud. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`speech:${user.id}`, 20, 60);
  const body = await readJson(request);
  // Kept in the library, unless the reply is from a temporary chat.
  const chat = await (await getDb())
    .prepare(
      `SELECT c.id FROM conversations c JOIN messages m ON m.conversation_id = c.id
        WHERE m.id = ? AND c.user_id = ? AND c.temporary = 1`,
    )
    .bind(text(body.message_id, "Message", 64, false), user.id)
    .first<{ id: string }>();
  const { row } = await makeSpeech(
    { userId: user.id, plan: await getPlan(user.id), signal: request.signal, conversationId: chat?.id },
    { text: text(body.text, "Text", 4000) },
  );
  return json({ asset: assetRef(row) });
});
