import { creditPack } from "@/lib/billing/plans";
import { verifyWebhook } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { json } from "@/lib/server/http";

interface Entitlement {
  uid: string;
  tier: string;
  status: string;
  active: boolean;
  expires_at: string | null;
  version: number;
}

interface Payment {
  uid: string;
  transaction_id: string;
  currency: string;
  amount: number;
  tier: string;
}

/**
 * Events from two Elixpo Pay products. Plans and extra credits are separate there,
 * because Pay keeps one entitlement per person and product: buying credits as part
 * of the plan product would replace the plan.
 */
export async function POST(request: Request) {
  const forCredits = new URL(request.url).searchParams.get("product") === "credits";
  const env = await getEnv();
  const secret = forCredits ? env.ELIXPO_PAY_CREDITS_WEBHOOK_SECRET : env.ELIXPO_PAY_WEBHOOK_SECRET;
  if (!secret) return json({ error: "not_configured" }, { status: 503 });
  const raw = await request.text();
  const valid = await verifyWebhook(
    secret,
    request.headers.get("x-elixpo-pay-timestamp"),
    request.headers.get("x-elixpo-pay-signature"),
    raw,
  );
  if (!valid) return json({ error: "bad_signature" }, { status: 401 });

  const event = JSON.parse(raw) as { id: string; type: string; data: Entitlement & Payment };
  if (forCredits) return event.type === "payment.captured" ? addCredits(env.DB, event.data) : ignore(event.type);
  if (event.type !== "entitlement.updated") return ignore(event.type);
  const { uid, tier, status, active, expires_at, version } = event.data;

  // `version` only rises, so a late or repeated delivery cannot undo a newer one.
  const { meta } = await env.DB.prepare(
    `INSERT INTO entitlements (user_id, tier, status, active, expires_at, version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET tier = excluded.tier, status = excluded.status,
       active = excluded.active, expires_at = excluded.expires_at, version = excluded.version,
       updated_at = excluded.updated_at
     WHERE excluded.version > entitlements.version`,
  )
    .bind(uid, tier, status, active ? 1 : 0, expires_at, version, Date.now())
    .run();
  if (!meta.changes) return json({ ok: true, duplicate: true });
  return json({ ok: true });
}

const ignore = (type: string) => json({ ok: true, ignored: type });

async function addCredits(db: D1Database, payment: Payment) {
  const pack = creditPack(payment.tier);
  if (!pack) {
    console.error(`Elixpo Pay: payment ${payment.transaction_id} is for an unknown pack, ${payment.tier}`);
    return json({ error: "unknown_pack" }, { status: 422 });
  }
  const { meta } = await db
    .prepare(
      `INSERT INTO credit_purchases (id, user_id, credits, currency, amount, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
    )
    .bind(payment.transaction_id, payment.uid, pack.credits, payment.currency, payment.amount, Date.now())
    .run();
  return json(meta.changes ? { ok: true } : { ok: true, duplicate: true });
}
