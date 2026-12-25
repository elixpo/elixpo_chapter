import { eraseUser } from "@/lib/server/account";
import { verifyWebhook } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { json } from "@/lib/server/http";

/** Keeps this app in step with Elixpo Accounts: deletion, access removal, renames. */
export async function POST(request: Request) {
  const env = await getEnv();
  if (!env.ELIXPO_ACCOUNTS_WEBHOOK_SECRET) return json({ error: "not_configured" }, { status: 503 });
  const raw = await request.text();
  const valid = await verifyWebhook(
    env.ELIXPO_ACCOUNTS_WEBHOOK_SECRET,
    request.headers.get("x-elixpo-timestamp"),
    request.headers.get("x-elixpo-signature"),
    raw,
  );
  if (!valid) return json({ error: "bad_signature" }, { status: 401 });

  const event = request.headers.get("x-elixpo-event") ?? "";
  const body = JSON.parse(raw) as Record<string, any>;
  const userId = body.user_id ?? body.data?.user_id ?? body.id;
  if (typeof userId !== "string" || !userId) return json({ error: "missing_user_id" }, { status: 400 });

  // The event name is a header the signature does not cover, so it must agree
  // with the signed body whenever the body names an event.
  if (typeof body.event === "string" && body.event !== event) {
    return json({ error: "event_mismatch" }, { status: 400 });
  }

  if (event === "user.deleted") {
    await eraseUser(userId);
  } else if (event === "app.revoked") {
    await env.DB.prepare("DELETE FROM auth_sessions WHERE user_id = ?").bind(userId).run();
  } else if (event === "user.updated") {
    const profile = body.data ?? body;
    await env.DB.prepare(
      "UPDATE users SET email = COALESCE(?, email), username = COALESCE(?, username), display_name = COALESCE(?, display_name), avatar_url = COALESCE(?, avatar_url) WHERE id = ?",
    )
      .bind(
        profile.email ?? null,
        profile.username ?? null,
        profile.display_name ?? profile.displayName ?? null,
        profile.avatar_url ?? profile.avatar ?? null,
        userId,
      )
      .run();
  } else {
    return json({ ok: true, ignored: event });
  }
  return json({ ok: true });
}
