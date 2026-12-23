import { afterEach, expect, test, vi } from "vitest";
import { POST as payWebhook } from "@/app/api/webhooks/pay/route";
import { CREDIT_PACKS, PLANS, POLLEN_PER_CREDIT } from "@/lib/billing/plans";
import { getBalance, getPlan, recordUsage, requireCredits } from "@/lib/billing/usage";
import { hmacSha256Hex } from "@/lib/server/crypto";
import { rateLimit } from "@/lib/server/http";
import catalogue from "../billing/catalog.json";
import packs from "../billing/credits.json";
import { addUser, world } from "./setup";

afterEach(() => vi.unstubAllGlobals());

async function signed(prefix: string, body: unknown, headers: Record<string, string> = {}) {
  const raw = JSON.stringify(body);
  const at = String(Math.floor(Date.now() / 1000));
  return new Request("https://chat.test/hook", {
    method: "POST",
    body: raw,
    headers: {
      ...headers,
      [`${prefix}-timestamp`]: at,
      [`${prefix}-signature`]: `sha256=${await hmacSha256Hex("s", `${at}.${raw}`)}`,
    },
  });
}
const pay = async (data: Record<string, unknown>) =>
  payWebhook(
    await signed("x-elixpo-pay", {
      id: "e",
      type: "entitlement.updated",
      data: { uid: "u1", status: "active", ...data },
    }),
  );

test("the paid plans match the catalogue sent to Elixpo Pay", () => {
  const text = JSON.stringify(catalogue);
  for (const plan of [PLANS.plus, PLANS.pro, PLANS.max]) {
    for (const price of [plan.price.usd, plan.price.inr]) {
      for (const amount of [price.month, price.year])
        expect(text, `${plan.id} ${amount}`).toContain(String(amount * 100));
    }
  }
});

test("a paid plan used in full still covers its models", () => {
  const rupeesPerDollar = 95;
  const kept = 0.97 / 1.18;
  for (const plan of [PLANS.plus, PLANS.pro, PLANS.max]) {
    const cost = plan.dailyCredits * 30 * POLLEN_PER_CREDIT;
    const { usd, inr } = plan.price;
    for (const month of [usd.month, usd.year / 12, inr.month / rupeesPerDollar, inr.year / 12 / rupeesPerDollar]) {
      expect(month * kept, plan.id).toBeGreaterThan(cost);
    }
  }
});

test("a payment unlocks the plan, and an older delivery cannot undo it", async () => {
  addUser();
  world.env.ELIXPO_PAY_WEBHOOK_SECRET = "s";
  const until = new Date(Date.now() + 86_400_000).toISOString();
  expect((await getPlan("u1")).id).toBe("free");
  await pay({ tier: "pro", active: true, expires_at: until, version: 2 });
  expect((await getPlan("u1")).id).toBe("pro");
  expect(await (await pay({ tier: "free", active: false, expires_at: null, version: 1 })).json()).toMatchObject({
    duplicate: true,
  });
  expect((await getPlan("u1")).id).toBe("pro");
  await pay({ tier: "pro", active: true, expires_at: "2020-01-01 00:00:00", version: 3 });
  expect((await getPlan("u1")).id).toBe("free");
});

test("a payment for someone who has not signed in yet is kept", async () => {
  world.env.ELIXPO_PAY_WEBHOOK_SECRET = "s";
  expect((await pay({ tier: "max", active: true, expires_at: null, version: 1 })).status).toBe(200);
  expect((await getPlan("u1")).id).toBe("max");
});

test("credit packs match their catalogue and cover their models", () => {
  for (const pack of CREDIT_PACKS) {
    const product = packs.products.find((p) => p.tier === pack.id);
    expect(product?.prices.map((p) => p.unit_amount)).toEqual([pack.price.inr * 100, pack.price.usd * 100]);
    for (const price of [pack.price.usd, pack.price.inr / 95]) {
      expect((price * 0.97) / 1.18, pack.id).toBeGreaterThan(pack.credits * POLLEN_PER_CREDIT);
    }
  }
});

const buyCredits = async (data = {}, secret = true) => {
  world.env.ELIXPO_PAY_CREDITS_WEBHOOK_SECRET = "s";
  const payment = { uid: "u1", transaction_id: "t1", tier: "credits_1000", currency: "USD", amount: 300, ...data };
  const request = await signed("x-elixpo-pay", { id: "e", type: "payment.captured", data: payment });
  return payWebhook(new Request(`https://chat.test/hook${secret ? "?product=credits" : ""}`, request));
};

test("extra credits are added once and spent after the daily ones", async () => {
  addUser();
  const model = { id: "m", pricing: { completionTextTokens: POLLEN_PER_CREDIT } } as any;
  const spend = (credits: number) =>
    recordUsage({ userId: "u1", kind: "text", model, usage: { outputTokens: credits } });
  const day = PLANS.free.dailyCredits;
  await buyCredits();
  expect(await (await buyCredits()).json()).toMatchObject({ duplicate: true });
  expect(await getBalance("u1", PLANS.free)).toEqual({ used: 0, daily: day, extra: 1000 });
  expect((await getPlan("u1")).id).toBe("free");

  await spend(day - 5);
  await spend(15);
  expect(await getBalance("u1", PLANS.free)).toEqual({ used: day, daily: 0, extra: 990 });
  await requireCredits("u1", PLANS.free, 990);
  await Promise.all([spend(600), spend(600)]);
  expect((await getBalance("u1", PLANS.free)).extra).toBe(0);
  await expect(requireCredits("u1", PLANS.free, 1)).rejects.toMatchObject({ code: "out_of_credits" });

  world.sql.exec("UPDATE usage_ledger SET day = '2020-01-01'");
  expect(await getBalance("u1", PLANS.free)).toEqual({ used: 0, daily: day, extra: 0 });
});

test("a credit payment for an unknown pack or the wrong product adds nothing", async () => {
  expect((await buyCredits({ tier: "credits_9" })).status).toBe(422);
  world.env.ELIXPO_PAY_WEBHOOK_SECRET = "s";
  expect(await (await buyCredits({}, false)).json()).toMatchObject({ ignored: "payment.captured" });
  expect(world.sql.prepare("SELECT COUNT(*) AS n FROM credit_purchases").get()?.n).toBe(0);
});

test("an unsigned payment event is refused", async () => {
  world.env.ELIXPO_PAY_WEBHOOK_SECRET = "s";
  expect((await payWebhook(new Request("https://chat.test", { method: "POST", body: "{}" }))).status).toBe(401);
});

test("work stops when the daily allowance is used", async () => {
  addUser();
  await requireCredits("u1", PLANS.free, PLANS.free.dailyCredits);
  world.sql
    .prepare(
      "INSERT INTO usage_ledger (id, user_id, day, kind, model, credits, created_at) VALUES ('l','u1',?,'text','m',?,0)",
    )
    .run(new Date().toISOString().slice(0, 10), PLANS.free.dailyCredits - 1);
  await requireCredits("u1", PLANS.free, 1);
  await expect(requireCredits("u1", PLANS.free, 2)).rejects.toMatchObject({ code: "out_of_credits" });
});

test("the rate limit counts per bucket", async () => {
  await rateLimit("a", 1, 3600);
  await rateLimit("b", 1, 3600);
  await expect(rateLimit("a", 1, 3600)).rejects.toMatchObject({ status: 429 });
});
