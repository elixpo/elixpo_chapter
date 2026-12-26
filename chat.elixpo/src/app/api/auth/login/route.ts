import { safeNext, startSignIn } from "@/lib/auth/accounts";
import { cookie } from "@/lib/auth/session";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const { url: location, state, verifier } = await startSignIn(url.origin);
  const pending = JSON.stringify({ state, verifier, next: safeNext(url.searchParams.get("next")) });
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Set-Cookie": cookie("elixpo_oauth", pending, 600, url.protocol === "https:"),
    },
  });
}
