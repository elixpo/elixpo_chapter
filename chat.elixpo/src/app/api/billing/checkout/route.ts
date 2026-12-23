import { isPlanId } from "@/lib/billing/plans";
import { getEnv } from "@/lib/server/env";
import { HttpError, json, rateLimit, readJson, withUser } from "@/lib/server/http";

/** Starts a hosted Elixpo Pay checkout. The price comes from Pay's own catalogue. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`checkout:${user.id}`, 10, 300);
  const body = await readJson(request);
  if (!isPlanId(body.tier) || body.tier === "free") throw new HttpError(400, "Choose a plan.", "bad_request");
  const env = await getEnv();
  if (!env.ELIXPO_PAY_API_KEY) {
    throw new HttpError(503, "Payments are not switched on yet.", "not_configured");
  }
  const response = await fetch(`${env.ELIXPO_PAY_BASE_URL || "https://payouts.elixpo.com"}/v1/checkout/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ELIXPO_PAY_API_KEY}` },
    body: JSON.stringify({
      tier: body.tier,
      currency: body.currency === "USD" ? "USD" : "INR",
      interval: body.interval === "year" ? "year" : "month",
      customer: { uid: user.id, email: user.email, name: user.displayName },
      success_url: `${env.APP_URL || new URL(request.url).origin}/settings?upgraded=1`,
    }),
  });
  if (!response.ok) {
    console.error(`Elixpo Pay checkout: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
    throw new HttpError(502, "Checkout could not be started. Try again.", "checkout_failed");
  }
  return json({ url: ((await response.json()) as { url: string }).url });
});
