import { isAspect, type MediaContext, makeEdit, makeImage, makeMusic, makeSpeech, makeVideo } from "@/lib/agent/media";
import { ProviderError } from "@/lib/agent/pollinations";
import { getPlan } from "@/lib/billing/usage";
import { HttpError, json, rateLimit, readJson, text, withUser } from "@/lib/server/http";
import { assetRef } from "@/lib/server/storage";

/** Direct generation for Studio, without the agent. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`studio:${user.id}`, 20, 60);
  const body = await readJson(request);
  const ctx: MediaContext = { userId: user.id, plan: await getPlan(user.id), signal: request.signal };
  const prompt = text(body.prompt, "Description", 4000);
  const model = text(body.model, "Model", 120, false) || undefined;
  const aspect = isAspect(body.aspect) ? body.aspect : "square";
  const seconds = Number(body.seconds) || 5;
  const references = Array.isArray(body.references)
    ? body.references.filter((id): id is string => typeof id === "string").slice(0, 4)
    : [];
  try {
    const { row, credits } = await (() => {
      switch (body.mode) {
        case "image":
          return references.length
            ? makeEdit(ctx, { prompt, assetIds: references, model })
            : makeImage(ctx, { prompt, aspect, model });
        case "video":
          return makeVideo(ctx, { prompt, seconds, aspect, model, frameId: references[0] });
        case "speech":
          return makeSpeech(ctx, { text: prompt, model, voice: text(body.voice, "Voice", 60, false) || undefined });
        case "music":
          return makeMusic(ctx, { prompt, seconds, model });
        default:
          throw new HttpError(400, "Choose what to make.", "bad_request");
      }
    })();
    return json({ asset: assetRef(row), model: row.model, credits });
  } catch (error) {
    if (error instanceof ProviderError) throw new HttpError(502, error.message, "provider");
    throw error;
  }
});
