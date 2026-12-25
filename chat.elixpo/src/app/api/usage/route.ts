import { getBalance, getPlan } from "@/lib/billing/usage";
import { getDb } from "@/lib/server/env";
import { json, withUser } from "@/lib/server/http";

export const GET = withUser(async (_request, user) => {
  const plan = await getPlan(user.id);
  const [balance, history] = await Promise.all([
    getBalance(user.id, plan),
    (await getDb())
      .prepare(
        "SELECT day, kind, SUM(credits) AS credits FROM usage_ledger WHERE user_id = ? AND day >= date('now', '-13 days') GROUP BY day, kind ORDER BY day",
      )
      .bind(user.id)
      .all<{ day: string; kind: string; credits: number }>(),
  ]);
  return json({
    plan: { id: plan.id, name: plan.name, expiresAt: plan.expiresAt },
    used: balance.used,
    extra: balance.extra,
    limit: plan.dailyCredits,
    history: history.results,
  });
});
