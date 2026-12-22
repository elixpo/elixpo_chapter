import type { SessionUser } from "@/lib/auth/session";
import { hmacSha256Hex } from "./crypto";
import { getEnv } from "./env";

/**
 * Triggers an Elixpo Mails template. A mail problem is logged and never breaks
 * the action that caused it. The idempotency key stops a retry sending twice.
 */
async function trigger(
  url: string | undefined,
  to: string,
  variables: Record<string, string>,
  idempotencyKey: string,
): Promise<void> {
  const env = await getEnv();
  if (!url || !env.MAILS_SIGNING_SECRET) return;
  const body = JSON.stringify({ to, variables, idempotency_key: idempotencyKey });
  const t = Math.floor(Date.now() / 1000);
  try {
    const signature = await hmacSha256Hex(env.MAILS_SIGNING_SECRET, `${t}.${body}`);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Elixpo-Signature": `t=${t},v1=${signature}` },
      body,
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) console.error(`Elixpo Mails: HTTP ${response.status}`);
  } catch (error) {
    console.error("Elixpo Mails could not be reached", error);
  }
}

/** The only email this app sends. Elixpo Pay emails people about payments and plans. */
export async function sendWelcome(user: SessionUser) {
  const env = await getEnv();
  await trigger(
    env.MAILS_WELCOME_URL,
    user.email,
    { name: user.displayName, app_url: env.APP_URL ?? "" },
    `chat-welcome-${user.id}`,
  );
}
