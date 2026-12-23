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
  /** Whole currency units. Elixpo Pay owns the charged amount: billing/catalog.json. */
  price: { usd: { month: number; year: number }; inr: { month: number; year: number } };
  features: string[];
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
    price: { usd: { month: 0, year: 0 }, inr: { month: 0, year: 0 } },
    features: [
      "30 credits a day",
      "Quick and Balanced packs",
      "Web search, images and voice",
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
    price: { usd: { month: 8, year: 80 }, inr: { month: 399, year: 3990 } },
    features: ["90 credits a day", "Deep pack for harder questions", "Everything in Free"],
  },
  pro: {
    id: "pro",
    name: "Pro",
    summary: "Code and video for daily work.",
    dailyCredits: 450,
    packs: ["quick", "balanced", "deep", "code"],
    video: true,
    price: { usd: { month: 20, year: 200 }, inr: { month: 1999, year: 19990 } },
    features: ["450 credits a day", "Code pack", "Video generation", "Everything in Plus"],
  },
  max: {
    id: "max",
    name: "Max",
    summary: "The largest allowance for heavy use.",
    dailyCredits: 1100,
    packs: ["quick", "balanced", "deep", "code"],
    video: true,
    price: { usd: { month: 50, year: 500 }, inr: { month: 4999, year: 49990 } },
    features: ["1,100 credits a day", "Everything in Pro"],
  },
};

export const isPlanId = (value: unknown): value is PlanId => typeof value === "string" && value in PLANS;

export interface Usage {
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  images?: number;
  seconds?: number;
  characters?: number;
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
  if (usage.characters) pollen += usage.characters * price("completionAudioTokens");
  return pollen;
}

export function creditsFor(model: CatalogModel, usage: Usage): number {
  return Math.max(1, Math.ceil(costInPollen(model, usage) / POLLEN_PER_CREDIT - 1e-9));
}
