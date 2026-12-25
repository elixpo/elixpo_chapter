import { base64Url, randomToken } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import type { SessionUser } from "./session";

const DEFAULT_BASE = "https://accounts.elixpo.com";

/** Only same-site paths may follow a sign-in, so `next` cannot redirect away. */
export function safeNext(value: string | null | undefined): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting them is the point
  if (!value?.startsWith("/") || /^\/[\\/]/.test(value) || /[\u0000-\u001f\\]/.test(value)) {
    return "/chat/new";
  }
  return value;
}

export async function startSignIn(origin: string) {
  const env = await getEnv();
  const state = randomToken(24);
  const verifier = randomToken(48);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const params = new URLSearchParams({
    response_type: "code",
    client_id: env.NEXT_PUBLIC_ELIXPO_ACCOUNTS_CLIENT_ID ?? "",
    redirect_uri: `${origin}/api/auth/callback`,
    scope: "openid profile email",
    state,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
  });
  const base = env.NEXT_PUBLIC_ELIXPO_ACCOUNTS_BASE_URL || DEFAULT_BASE;
  return { url: `${base}/oauth/authorize?${params}`, state, verifier };
}

/** Swaps the code for a profile. The Accounts tokens are dropped afterwards. */
export async function completeSignIn(code: string, verifier: string, origin: string): Promise<SessionUser> {
  const env = await getEnv();
  const base = env.NEXT_PUBLIC_ELIXPO_ACCOUNTS_BASE_URL || DEFAULT_BASE;
  const tokenResponse = await fetch(`${base}/api/auth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: env.NEXT_PUBLIC_ELIXPO_ACCOUNTS_CLIENT_ID,
      client_secret: env.ELIXPO_OAUTH_CLIENT_SECRET,
      redirect_uri: `${origin}/api/auth/callback`,
    }),
  });
  if (!tokenResponse.ok) throw new Error(`Accounts token exchange: HTTP ${tokenResponse.status}`);
  const { access_token } = (await tokenResponse.json()) as { access_token: string };

  const profileResponse = await fetch(`${base}/api/auth/me`, {
    headers: { Authorization: `Bearer ${access_token}` },
  });
  if (!profileResponse.ok) throw new Error(`Accounts profile: HTTP ${profileResponse.status}`);
  const profile = (await profileResponse.json()) as Record<string, string | undefined>;
  if (!profile.id || !profile.email) throw new Error("Accounts profile has no id or email");
  return {
    id: profile.id,
    email: profile.email,
    username: profile.username ?? null,
    displayName: profile.displayName || profile.email.split("@")[0],
    avatarUrl: profile.avatarUrl ?? profile.avatar ?? null,
  };
}
