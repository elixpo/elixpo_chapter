import { type CatalogModel, findModel } from "./catalog.ts";

/**
 * Model packs. The first choice in each list is the route Crumb ships
 * (crumb.elixpo docs/development/model-policy.md), so an agent behaves the same
 * in the terminal and on the web. The rest are used when that route is gone or
 * failing. tests/models.test.ts fails if a first choice leaves the catalogue.
 */

export type PackId = "quick" | "balanced" | "deep" | "code";

export interface Pack {
  id: PackId;
  name: string;
  description: string;
  models: string[];
  /** Upper bounds for one turn. */
  maxSteps: number;
  maxToolCalls: number;
}

export const PACKS: Record<PackId, Pack> = {
  quick: {
    id: "quick",
    name: "Quick",
    description: "Short answers with little waiting",
    models: ["openai/gpt-5.4-nano", "openai/gpt-6-luna", "z-ai/glm-5.3-flash"],
    maxSteps: 4,
    maxToolCalls: 6,
  },
  balanced: {
    id: "balanced",
    name: "Balanced",
    description: "Everyday work, search and media",
    models: ["openai/gpt-6-luna", "openai/gpt-5.6-luna", "deepseek/deepseek-v4.1-flash-1017"],
    maxSteps: 10,
    maxToolCalls: 20,
  },
  deep: {
    id: "deep",
    name: "Deep",
    description: "Hard questions and longer research",
    models: ["openai/gpt-6.1-sol", "openai/gpt-6.2-sol", "moonshotai/kimi-k3.1-pro"],
    maxSteps: 20,
    maxToolCalls: 40,
  },
  code: {
    id: "code",
    name: "Code",
    description: "Programming, apps and artifacts",
    models: ["openai/gpt-5.3-codex", "openai/gpt-6.1-sol", "x-ai/grok-4.7"],
    maxSteps: 16,
    maxToolCalls: 30,
  },
};

export type MediaTask = "search" | "image" | "edit" | "video" | "speech" | "music" | "transcription";

export const MEDIA_ROUTES: Record<MediaTask, string[]> = {
  search: ["perplexity/sonar", "google/gemini-2.5-flash-lite:search"],
  image: ["black-forest-labs/flux.1-schnell", "tongyi-mai/z-image-turbo"],
  edit: ["black-forest-labs/flux.2-klein-4b", "microsoft/mai-image-2.7-flash"],
  video: ["alibaba/wan-2.2-fast", "x-ai/grok-imagine-video-1.5-lite"],
  speech: ["elevenlabs/eleven-flash-v2.5", "openai/tts-1"],
  music: ["elevenlabs/music-v2.5", "google/lyria-3.5"],
  transcription: ["openai/whisper-large-v3", "openai/whisper-large-v3-turbo"],
};

export const isPackId = (value: unknown): value is PackId => typeof value === "string" && value in PACKS;

/** Usable candidates in order: healthy or unknown first, degraded after, down never. */
export function resolveRoute(models: CatalogModel[], candidates: string[]): CatalogModel[] {
  const found = candidates
    .map((id) => findModel(models, id))
    .filter((m): m is CatalogModel => Boolean(m) && m?.health !== "down");
  return [...found.filter((m) => m.health !== "degraded"), ...found.filter((m) => m.health === "degraded")];
}
