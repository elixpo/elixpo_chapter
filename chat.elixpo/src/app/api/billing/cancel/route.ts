import { getEnv } from "@/lib/server/env";
import { HttpError, json, rateLimit, withUser } from "@/lib/server/http";

/** Stops renewal. Access stays until the paid period ends; Pay then sends a webhook. */
export const POST = withUser(async (_request, user) => {
  await rateLimit(`cancel:${user.id}`, 5, 300);
  const env = await getEnv();
  if (!env.ELIXPO_PAY_API_KEY) throw new HttpError(503, "Payments are not switched on yet.", "not_configured");
  const response = await fetch(`${env.ELIXPO_PAY_BASE_URL || "https://payouts.elixpo.com"}/v1/subscriptions/cancel`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ELIXPO_PAY_API_KEY}` },
    body: JSON.stringify({ customer: { uid: user.id } }),
  });
  if (response.status === 404) throw new HttpError(404, "There is no renewing plan to cancel.", "not_found");
  if (!response.ok) throw new HttpError(502, "The plan could not be cancelled. Try again.", "cancel_failed");
  const { current_period_end } = (await response.json()) as { current_period_end: string | null };
  return json({ endsAt: current_period_end });
});
