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

export async function POST(request: Request) {
  const env = await getEnv();
  if (!env.ELIXPO_PAY_WEBHOOK_SECRET) return json({ error: "not_configured" }, { status: 503 });
  const raw = await request.text();
  const valid = await verifyWebhook(
    env.ELIXPO_PAY_WEBHOOK_SECRET,
    request.headers.get("x-elixpo-pay-timestamp"),
    request.headers.get("x-elixpo-pay-signature"),
    raw,
  );
  if (!valid) return json({ error: "bad_signature" }, { status: 401 });

  const event = JSON.parse(raw) as { id: string; type: string; data: Entitlement };
  if (event.type !== "entitlement.updated") return json({ ok: true, ignored: event.type });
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
