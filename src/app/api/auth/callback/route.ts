import { completeSignIn, safeNext } from "@/lib/auth/accounts";
import { cookie, createSession, readCookie, upsertUser } from "@/lib/auth/session";
import { constantTimeEqual } from "@/lib/server/crypto";
import { sendWelcome } from "@/lib/server/mail";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const headers = new Headers();
  headers.append("Set-Cookie", cookie("elixpo_oauth", "", 0, secure));
  const go = (path: string) => {
    headers.set("Location", new URL(path, url.origin).href);
    return new Response(null, { status: 302, headers });
  };
  try {
    const pending = JSON.parse(readCookie(request.headers.get("cookie"), "elixpo_oauth") ?? "null");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state") ?? "";
    if (!pending || !code || !constantTimeEqual(state, String(pending.state))) {
      return go("/?error=sign_in_expired");
    }
    const user = await completeSignIn(code, pending.verifier, url.origin);
    const { isNew } = await upsertUser(user);
    headers.append("Set-Cookie", await createSession(user.id, secure));
    if (isNew) await sendWelcome(user);
    return go(safeNext(pending.next));
  } catch (error) {
    console.error("Sign-in failed", error);
    return go("/?error=sign_in_failed");
  }
}
