import { nanoid } from "nanoid";
import type { CatalogModel } from "@/lib/models/catalog";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { creditsFor, isPlanId, PLANS, type Plan, type Usage } from "./plans";

export type UsageKind = "text" | "search" | "image" | "video" | "audio" | "transcription";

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

export async function creditsUsedToday(userId: string): Promise<number> {
  const row = await (await getDb())
    .prepare("SELECT COALESCE(SUM(credits), 0) AS used FROM usage_ledger WHERE user_id = ? AND day = ?")
    .bind(userId, today())
    .first<{ used: number }>();
  return row?.used ?? 0;
}

/** Refuses work the remaining daily allowance cannot cover. */
export async function requireCredits(userId: string, plan: Plan, needed = 1): Promise<void> {
  const left = plan.dailyCredits - (await creditsUsedToday(userId));
  if (left < needed) {
    throw new HttpError(
      402,
      left <= 0
        ? "You have used today's credits. They reset at 00:00 UTC."
        : `This needs about ${needed} credits and you have ${left} left today.`,
      "out_of_credits",
    );
  }
}

export async function recordUsage(entry: {
  userId: string;
  kind: UsageKind;
  model: CatalogModel;
  usage: Usage;
  runId?: string;
}): Promise<number> {
  const credits = creditsFor(entry.model, entry.usage);
  await (await getDb())
    .prepare(
      `INSERT INTO usage_ledger (id, user_id, day, kind, model, credits, run_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(nanoid(), entry.userId, today(), entry.kind, entry.model.id, credits, entry.runId ?? null, Date.now())
    .run();
  return credits;
}
