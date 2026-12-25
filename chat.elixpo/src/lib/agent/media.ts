import { costInPollen, creditsFor, type Plan, type Usage } from "@/lib/billing/plans";
import type { UsageKind } from "@/lib/billing/usage";
import { recordUsage, requireCredits } from "@/lib/billing/usage";
import type { CatalogModel } from "@/lib/models/catalog";
import type { MediaTask } from "@/lib/models/packs";
import { modelsForTask } from "@/lib/models/registry";
import { HttpError } from "@/lib/server/http";
import { type AssetRow, getAssets, readMedia, saveAsset, storageTarget } from "@/lib/server/storage";
import { editImage, generateAudio, generateImage, generateVideo, type Media, withFallback } from "./pollinations";

/** Who is asking and where the result belongs. Shared by the agent and Studio. */
export interface MediaContext {
  userId: string;
  plan: Plan;
  conversationId?: string | null;
  projectId?: string | null;
  runId?: string;
  signal?: AbortSignal;
  /** Credits left under the limit of a scheduled task. */
  creditsLeft?: () => number;
}

export const ASPECTS = {
  square: [1024, 1024],
  landscape: [1344, 768],
  portrait: [768, 1344],
} as const;
export type Aspect = keyof typeof ASPECTS;
export const isAspect = (value: unknown): value is Aspect => typeof value === "string" && value in ASPECTS;

export interface MadeAsset {
  row: AssetRow;
  credits: number;
}

async function make(
  ctx: MediaContext,
  job: {
    task: MediaTask;
    kind: UsageKind;
    model?: string;
    usage: Usage;
    prompt: string;
    params: Record<string, unknown>;
    accepts: (model: CatalogModel) => boolean;
    run: (model: CatalogModel) => Promise<Media>;
  },
): Promise<MadeAsset> {
  const route = await modelsForTask(job.task, job.model, ctx.plan.video);
  if (job.model && (!route[0] || !job.accepts(route[0]))) {
    throw new HttpError(400, "That model cannot do this. Choose another one.", "bad_model");
  }
  // Some models are priced in units we cannot count up front. They would run at a loss, so they are left out.
  const priced = (m: CatalogModel) => costInPollen(m, job.usage) > 0;
  if (job.model && !priced(route[0])) {
    throw new HttpError(400, "That model is not available here yet. Choose another one.", "bad_model");
  }
  const candidates = route.filter((m) => job.accepts(m) && priced(m));
  if (!candidates.length) throw new HttpError(503, "No model is available for this right now.");
  // Hold the dearest candidate's price, since a fallback may be the one that runs.
  const needed = Math.max(...candidates.map((m) => creditsFor(m, job.usage)));
  await requireCredits(ctx.userId, ctx.plan, needed);
  if (ctx.creditsLeft && ctx.creditsLeft() < needed) {
    throw new HttpError(402, "This would go over the credit limit of the task.", "task_limit");
  }
  // Checked first, so a broken storage connection fails before any credits are spent.
  const target = await storageTarget(ctx.userId);
  const { model, value } = await withFallback(candidates, job.run);
  const credits = await recordUsage({
    userId: ctx.userId,
    kind: job.kind,
    model,
    usage: job.usage,
    runId: ctx.runId,
  });
  const row = await saveAsset({
    userId: ctx.userId,
    media: value,
    origin: "generated",
    target,
    conversationId: ctx.conversationId,
    projectId: ctx.projectId,
    prompt: job.prompt,
    model: model.id,
    params: job.params,
  });
  return { row, credits };
}

export async function makeImage(
  ctx: MediaContext,
  options: { prompt: string; aspect: Aspect; model?: string; seed?: number },
): Promise<MadeAsset> {
  const [width, height] = ASPECTS[options.aspect];
  const seed = options.seed ?? Math.floor(Math.random() * 2 ** 31);
  return make(ctx, {
    task: "image",
    kind: "image",
    model: options.model,
    usage: { images: 1 },
    prompt: options.prompt,
    params: { aspect: options.aspect, seed },
    accepts: (m) => m.output.includes("image"),
    run: (m) => generateImage(m, { prompt: options.prompt, width, height, seed }, ctx.signal),
  });
}

export async function makeEdit(
  ctx: MediaContext,
  options: { prompt: string; assetIds: string[]; model?: string },
): Promise<MadeAsset> {
  const rows = await getAssets(ctx.userId, options.assetIds.slice(0, 4));
  if (!rows.length || rows.some((row) => row.kind !== "image")) {
    throw new HttpError(400, "Editing needs at least one image.", "bad_request");
  }
  const images = await Promise.all(rows.map(async (row) => ({ media: await readMedia(row), name: row.name })));
  return make(ctx, {
    task: "edit",
    kind: "image",
    model: options.model,
    usage: { images: 1 },
    prompt: options.prompt,
    params: { sources: rows.map((row) => row.id) },
    accepts: (m) => m.output.includes("image") && m.input.includes("image"),
    run: (m) => editImage(m, { prompt: options.prompt, images }, ctx.signal),
  });
}

export async function makeVideo(
  ctx: MediaContext,
  options: { prompt: string; seconds: number; aspect: Aspect; frameId?: string; model?: string },
): Promise<MadeAsset> {
  if (!ctx.plan.video) {
    throw new HttpError(402, "Video is part of the Pro and Max plans.", "upgrade_required");
  }
  const seconds = Math.min(10, Math.max(2, Math.round(options.seconds)));
  const frame = options.frameId ? await readMedia((await getAssets(ctx.userId, [options.frameId]))[0]) : undefined;
  const aspectRatio = { square: "1:1", landscape: "16:9", portrait: "9:16" }[options.aspect];
  return make(ctx, {
    task: "video",
    kind: "video",
    model: options.model,
    usage: { seconds },
    prompt: options.prompt,
    params: { seconds, aspect: options.aspect },
    accepts: (m) => m.output.includes("video") && Boolean(m.pricing.completionVideoSeconds),
    run: (m) => generateVideo(m, { prompt: options.prompt, seconds, aspectRatio, frame }, ctx.signal),
  });
}

export async function makeSpeech(
  ctx: MediaContext,
  options: { text: string; voice?: string; model?: string },
): Promise<MadeAsset> {
  return make(ctx, {
    task: "speech",
    kind: "audio",
    model: options.model,
    usage: { characters: options.text.length },
    prompt: options.text,
    params: { voice: options.voice ?? null },
    accepts: (m) => m.output.includes("audio") && Boolean(m.pricing.completionAudioTokens),
    run: (m) =>
      generateAudio(
        m,
        // A voice name belongs to one model, so a fallback uses its own first voice.
        {
          input: options.text,
          voice: options.voice && m.voices.includes(options.voice) ? options.voice : m.voices[0],
        },
        ctx.signal,
      ),
  });
}

export async function makeMusic(
  ctx: MediaContext,
  options: { prompt: string; seconds: number; model?: string },
): Promise<MadeAsset> {
  const seconds = Math.min(60, Math.max(5, Math.round(options.seconds)));
  return make(ctx, {
    task: "music",
    kind: "audio",
    model: options.model,
    usage: { seconds },
    prompt: options.prompt,
    params: { seconds, music: true },
    accepts: (m) => m.output.includes("audio") && Boolean(m.pricing.completionAudioSeconds),
    run: (m) => generateAudio(m, { input: options.prompt, seconds }, ctx.signal),
  });
}
