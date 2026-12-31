import { ProviderError } from "@/lib/agent/pollinations";
import { getPlan } from "@/lib/billing/usage";
import { indexStep } from "@/lib/documents/search";
import { ensureDocument } from "@/lib/documents/store";
import { HttpError, json, rateLimit, withUser } from "@/lib/server/http";
import { getAsset } from "@/lib/server/storage";

/** Indexes the next few pages of a long file. The browser calls it until `done`. */
export const POST = withUser<{ id: string }>(async (request, user, { id }) => {
  await rateLimit(`index:${user.id}`, 120, 60);
  const document = await ensureDocument(await getAsset(user.id, id));
  const ctx = { userId: user.id, plan: await getPlan(user.id), signal: request.signal };
  try {
    return json(await indexStep(ctx, document));
  } catch (error) {
    throw error instanceof ProviderError ? new HttpError(502, error.message, "provider") : error;
  }
});
