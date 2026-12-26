import type { CatalogModel } from "@/lib/models/catalog";
import type { PackId } from "@/lib/models/packs";

export type PlanId = "free" | "plus" | "pro" | "max";

export interface Plan {
  id: PlanId;
  name: string;
  summary: string;
  dailyCredits: number;
  packs: PackId[];
  video: boolean;
  sandbox: SandboxLimits;
  /** Research reports: how many a day and how deep. `rounds` is how often it looks for gaps. */
  research: { perDay: number; questions: number; pages: number; rounds: number };
  /** Scheduled tasks that can be active at the same time. */
  tasks: number;
  /** Whole currency units. Elixpo Pay owns the charged amount: billing/catalog.json. */
  price: { usd: { month: number; year: number }; inr: { month: number; year: number } };
  features: string[];
}

export interface SandboxLimits {
  /** Seconds one Python run may take. */
  runSeconds: number;
  /** Code sessions that may work at the same time. */
  working: number;
  /** Code sessions that may be kept. */
  kept: number;
  /** Minutes one request in a code session may take. */
  turnMinutes: number;
  /** Credits one request in a code session may spend on models. */
  turnCredits: number;
}

/**
 * One credit is 0.001 pollen of model cost (about $0.001). The allowances are set so
 * that a plan used in full every day still covers its models after 18% GST and the
 * payment fee, in both currencies and on yearly billing. tests/billing.test.ts checks it.
 */
export const POLLEN_PER_CREDIT = 0.001;

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    summary: "Chat, search and images to get started.",
    dailyCredits: 30,
    packs: ["quick", "balanced"],
    video: false,
    sandbox: { runSeconds: 60, working: 1, kept: 3, turnMinutes: 10, turnCredits: 25 },
    research: { perDay: 1, questions: 3, pages: 4, rounds: 1 },
    tasks: 1,
    price: { usd: { month: 0, year: 0 }, inr: { month: 0, year: 0 } },
    features: [
      "30 credits a day",
      "Quick and Balanced packs",
      "Web search, images and voice",
      "Code sessions and one scheduled task",
      "Projects, memory and artifacts",
    ],
  },
  plus: {
    id: "plus",
    name: "Plus",
    summary: "Room for everyday use.",
    dailyCredits: 90,
    packs: ["quick", "balanced", "deep"],
    video: false,
    sandbox: { runSeconds: 120, working: 1, kept: 10, turnMinutes: 20, turnCredits: 80 },
    research: { perDay: 3, questions: 5, pages: 10, rounds: 1 },
    tasks: 5,
    price: { usd: { month: 8, year: 80 }, inr: { month: 399, year: 3990 } },
    features: [
      "90 credits a day",
      "Deep pack for harder questions",
      "3 research reports a day, 5 scheduled tasks",
      "Everything in Free",
    ],
  },
  pro: {
    id: "pro",
    name: "Pro",
    summary: "Code and video for daily work.",
    dailyCredits: 450,
    packs: ["quick", "balanced", "deep", "code"],
    video: true,
    sandbox: { runSeconds: 240, working: 2, kept: 30, turnMinutes: 45, turnCredits: 300 },
    research: { perDay: 10, questions: 8, pages: 20, rounds: 2 },
    tasks: 20,
    price: { usd: { month: 20, year: 200 }, inr: { month: 1999, year: 19990 } },
    features: [
      "450 credits a day",
      "Code pack and longer code sessions",
      "Video generation",
      "10 research reports a day, 20 scheduled tasks",
      "Everything in Plus",
    ],
  },
  max: {
    id: "max",
    name: "Max",
    summary: "The largest allowance for heavy use.",
    dailyCredits: 1100,
    packs: ["quick", "balanced", "deep", "code"],
    video: true,
    sandbox: { runSeconds: 240, working: 3, kept: 60, turnMinutes: 55, turnCredits: 1000 },
    research: { perDay: 20, questions: 10, pages: 30, rounds: 2 },
    tasks: 50,
    price: { usd: { month: 50, year: 500 }, inr: { month: 4999, year: 49990 } },
    features: [
      "1,100 credits a day",
      "20 research reports a day, 50 scheduled tasks",
      "Three code sessions at once",
      "Everything in Pro",
    ],
  },
};

/** Extra credits, bought once and used after the daily allowance. Prices are also in billing/credits.json. */
export const CREDIT_PACKS = [
  { id: "credits_1000", credits: 1000, price: { usd: 3, inr: 249 } },
  { id: "credits_5000", credits: 5000, price: { usd: 12, inr: 999 } },
  { id: "credits_15000", credits: 15_000, price: { usd: 30, inr: 2499 } },
] as const;
export const creditPack = (id: unknown) => CREDIT_PACKS.find((pack) => pack.id === id);

export const isPlanId = (value: unknown): value is PlanId => typeof value === "string" && value in PLANS;

export interface Usage {
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  images?: number;
  seconds?: number;
  characters?: number;
  /** Tokens of sound in a voice call. The text counts above leave them out. */
  audioInputTokens?: number;
  cachedAudioTokens?: number;
  audioOutputTokens?: number;
}

/** Token-priced image models report no count up front; this is a typical image. */
const TOKENS_PER_IMAGE = 1500;

/** Model cost in pollen, from the catalogue's own unit prices. */
export function costInPollen(model: CatalogModel, usage: Usage): number {
  const price = (key: string) => model.pricing[key] ?? 0;
  let pollen = 0;
  const cached = Math.min(usage.cachedTokens ?? 0, usage.inputTokens ?? 0);
  pollen += ((usage.inputTokens ?? 0) - cached) * price("promptTextTokens");
  pollen += cached * (model.pricing.promptCachedTokens ?? price("promptTextTokens"));
  pollen += (usage.outputTokens ?? 0) * price("completionTextTokens");
  if (usage.images) {
    // A price of 0.001 or more is per image. Smaller values are per token.
    const unit = price("completionImageTokens");
    pollen += usage.images * (unit >= 0.001 ? unit : unit * TOKENS_PER_IMAGE);
  }
  if (usage.seconds) {
    pollen +=
      usage.seconds * (price("completionVideoSeconds") + price("completionAudioSeconds") + price("promptAudioSeconds"));
  }
  if (usage.audioInputTokens || usage.audioOutputTokens) {
    // Cached sound costs about five times cached text. The catalogue lists it outside its price table.
    const heard = Math.min(usage.cachedAudioTokens ?? 0, usage.audioInputTokens ?? 0);
    pollen += ((usage.audioInputTokens ?? 0) - heard) * price("promptAudioTokens");
    pollen += heard * (price("promptCachedTokens") * 5 || price("promptAudioTokens"));
    pollen += (usage.audioOutputTokens ?? 0) * price("completionAudioTokens");
  }
  if (usage.characters) pollen += usage.characters * price("completionAudioTokens");
  return pollen;
}

export function creditsFor(model: CatalogModel, usage: Usage): number {
  return Math.max(1, Math.ceil(costInPollen(model, usage) / POLLEN_PER_CREDIT - 1e-9));
}
