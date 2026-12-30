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

/** How long a model thinks. Automatic leaves the choice to the model. */
export const EFFORTS = { auto: "Automatic", low: "Low", medium: "Medium", high: "High" } as const;
export type Effort = keyof typeof EFFORTS;
export const isEffort = (value: unknown): value is Effort => typeof value === "string" && Object.hasOwn(EFFORTS, value);

/**
 * Models a person can pick by name. `pack` is what their plan must include.
 * The chosen model goes first and the pack's own models stay as fallbacks.
 */
export const CHAT_MODELS: { id: string; name: string; pack: PackId; note: string }[] = [
  { id: "openai/gpt-6-luna", name: "GPT-6 Luna", pack: "balanced", note: "Quick all-rounder" },
  { id: "openai/gpt-5.4-nano", name: "GPT-5.4 Nano", pack: "quick", note: "Fastest replies" },
  { id: "anthropic/claude-haiku-5.5", name: "Claude Haiku 5.5", pack: "balanced", note: "Clear writing" },
  { id: "deepseek/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash", pack: "balanced", note: "Maths and logic" },
  { id: "qwen/qwen3.8-flash", name: "Qwen3.8 Flash", pack: "balanced", note: "Many languages" },
  { id: "openai/gpt-6.2-sol", name: "GPT-6.2 Sol", pack: "deep", note: "Hard questions" },
  { id: "google/gemini-4-hydrogen", name: "Gemini 4 Hydrogen", pack: "deep", note: "Long documents" },
  { id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", pack: "deep", note: "Research and planning" },
  { id: "x-ai/grok-4.7", name: "Grok 4.7", pack: "deep", note: "Direct answers" },
  { id: "anthropic/claude-sonnet-5.6", name: "Claude Sonnet 5.6", pack: "code", note: "Writing and code" },
  { id: "openai/gpt-5.3-codex", name: "GPT-5.3 Codex", pack: "code", note: "Programming" },
  { id: "anthropic/claude-opus-5.6", name: "Claude Opus 5.6", pack: "code", note: "Hardest work, most credits" },
];

/** What a message is for, when the person picks it from the add menu. */
export const FOCUSES = {
  research: {
    name: "Research",
    prompt:
      "The user chose Research for this message. Search several times from different angles, open the best pages, compare them, and write the findings with a source beside every claim. Put a long report in a markdown artifact.",
  },
  image: { name: "Image", prompt: "The user chose Image for this message. Make it with generate_image or edit_image." },
  video: { name: "Video", prompt: "The user chose Video for this message. Make it with generate_video." },
  document: {
    name: "Document",
    prompt: "The user chose Document for this message. Write the result as a markdown artifact, ready to use.",
  },
  app: {
    name: "App",
    prompt:
      "The user chose App for this message. Build it as one self-contained html artifact that works at phone size.",
  },
} as const;
export type Focus = keyof typeof FOCUSES;
export const isFocus = (value: unknown): value is Focus => typeof value === "string" && Object.hasOwn(FOCUSES, value);

/** Live voice calls. The larger model costs about four times as much, so a day's credits would last a minute or two. */
export const VOICE_MODEL = "openai/gpt-realtime-2.1-mini";

export type MediaTask =
  "search" | "image" | "edit" | "video" | "speech" | "music" | "transcription" | "reading" | "embedding";

export const MEDIA_ROUTES: Record<MediaTask, string[]> = {
  search: ["perplexity/sonar", "google/gemini-2.5-flash-lite:search"],
  image: ["black-forest-labs/flux.1-schnell", "tongyi-mai/z-image-turbo"],
  edit: ["black-forest-labs/flux.2-klein-4b", "microsoft/mai-image-2.7-flash"],
  video: ["alibaba/wan-2.2-fast", "x-ai/grok-imagine-video-1.5-lite"],
  speech: ["elevenlabs/eleven-flash-v2.5", "openai/tts-1"],
  music: ["elevenlabs/music-v2.5", "google/lyria-3.5"],
  transcription: ["openai/whisper-large-v3", "openai/whisper-large-v3-turbo"],
  // Reads the words in a picture of a page.
  reading: ["openai/gpt-6-luna", "openai/gpt-5.4-nano"],
  embedding: ["cohere/embed-v5.0-fast", "openai/text-embedding-3-small"],
};

/** Where paid plans start instead. The routes above stay as their fallbacks. */
export const PAID_MEDIA_ROUTES: Partial<Record<MediaTask, string[]>> = {
  image: ["meta/muse-image-2"],
  edit: ["meta/muse-image-2"],
  video: ["bytedance/seedance-1-pro-fast"],
};

export const isPackId = (value: unknown): value is PackId => typeof value === "string" && value in PACKS;

/** Usable candidates in order: healthy or unknown first, degraded after, down never. */
export function resolveRoute(models: CatalogModel[], candidates: string[]): CatalogModel[] {
  const found = candidates
    .map((id) => findModel(models, id))
    .filter((m): m is CatalogModel => Boolean(m) && m?.health !== "down");
  return [...found.filter((m) => m.health !== "degraded"), ...found.filter((m) => m.health === "degraded")];
}
