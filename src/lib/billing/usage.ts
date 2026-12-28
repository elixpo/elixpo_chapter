import { nanoid } from "nanoid";
import type { CatalogModel } from "@/lib/models/catalog";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { creditsFor, isPlanId, PLANS, type Plan, type Usage } from "./plans";

export type UsageKind = "text" | "search" | "image" | "video" | "audio" | "transcription" | "sandbox";

const today = () => new Date().toISOString().slice(0, 10);

export async function getPlan(userId: string): Promise<Plan & { expiresAt: string | null }> {
  const row = await (await getDb())
    .prepare("SELECT tier, active, expires_at FROM entitlements WHERE user_id = ?")
    .bind(userId)
    .first<{ tier: string; active: number; expires_at: string | null }>();
  const expires = row?.expires_at ? Date.parse(row.expires_at.replace(" ", "T")) : null;
  const live = row?.active && (expires === null || expires > Date.now()) && isPlanId(row.tier);
  return live ? { ...PLANS[row.tier as Plan["id"]], expiresAt: row.expires_at } : { ...PLANS.free, expiresAt: null };
}

export interface Balance {
  /** Daily credits used today. */
  used: number;
  /** Daily credits left today. */
  daily: number;
  /** Extra credits left. They do not reset. */
  extra: number;
}

const USED_TODAY = "(SELECT COALESCE(SUM(credits - extra), 0) FROM usage_ledger WHERE user_id = ?1 AND day = ?2)";
const EXTRA_LEFT = `((SELECT COALESCE(SUM(credits), 0) FROM credit_purchases WHERE user_id = ?1)
  - (SELECT COALESCE(SUM(extra), 0) FROM usage_ledger WHERE user_id = ?1 AND extra > 0))`;

export async function getBalance(userId: string, plan: Plan): Promise<Balance> {
  const row = await (await getDb())
    .prepare(`SELECT ${USED_TODAY} AS used, ${EXTRA_LEFT} AS extra`)
    .bind(userId, today())
    .first<{ used: number; extra: number }>();
  const { used, extra } = row ?? { used: 0, extra: 0 };
  return { used, daily: Math.max(0, plan.dailyCredits - used), extra: Math.max(0, extra) };
}

/** Refuses work that the credits left cannot cover. */
export async function requireCredits(userId: string, plan: Plan, needed = 1): Promise<void> {
  const { daily, extra } = await getBalance(userId, plan);
  const left = daily + extra;
  if (left < needed) {
    throw new HttpError(
      402,
      left <= 0
        ? "You have used today's credits. They refill at 00:00 UTC, or you can add extra credits now."
        : `This needs about ${needed} credits and you have ${left} left.`,
      "out_of_credits",
    );
  }
}

/** Writes down what a call cost. */
export async function recordUsage(entry: {
  userId: string;
  kind: UsageKind;
  model: CatalogModel;
  usage: Usage;
  runId?: string;
}): Promise<number> {
  const credits = creditsFor(entry.model, entry.usage);
  await recordCredits({ ...entry, model: entry.model.id, credits });
  return credits;
}

/** Charges credits for something. The daily allowance pays first, then extra credits. */
export async function recordCredits(entry: {
  userId: string;
  kind: UsageKind;
  /** The model or service that was used. */
  model: string;
  credits: number;
  runId?: string;
}): Promise<void> {
  const { dailyCredits } = await getPlan(entry.userId);
  // One statement, so two calls that end together cannot spend the same credits twice.
  await (await getDb())
    .prepare(
      `INSERT INTO usage_ledger (id, user_id, day, kind, model, credits, extra, run_id, created_at)
       SELECT ?3, ?1, ?2, ?4, ?5, ?6,
         MAX(0, MIN(?6 - MAX(0, ?7 - ${USED_TODAY}), ${EXTRA_LEFT})), ?8, ?9`,
    )
    .bind(
      entry.userId,
      today(),
      nanoid(),
      entry.kind,
      entry.model,
      entry.credits,
      dailyCredits,
      entry.runId ?? null,
      Date.now(),
    )
    .run();
}
