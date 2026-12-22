import { cookie, readCookie } from "@/lib/auth/session";
import { completeConnection, UnknownCloudError } from "@/lib/server/cloudinary-connection";
import { constantTimeEqual } from "@/lib/server/crypto";
import { withUser } from "@/lib/server/http";

export const GET = withUser(async (request, user) => {
  const url = new URL(request.url);
  const done = (result: string) =>
    new Response(null, {
      status: 302,
      headers: {
        Location: new URL(`/settings?cloudinary=${result}`, url.origin).href,
        "Set-Cookie": cookie("elixpo_cloudinary", "", 0, url.protocol === "https:"),
      },
    });
  if (url.searchParams.get("error") === "access_denied") return done("denied");
  try {
    const pending = JSON.parse(readCookie(request.headers.get("cookie"), "elixpo_cloudinary") ?? "null");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state") ?? "";
    if (!pending || !code || pending.userId !== user.id || !constantTimeEqual(state, String(pending.state))) {
      return done("expired");
    }
    await completeConnection({ userId: user.id, code, origin: url.origin, cloudName: pending.cloudName });
    return done("connected");
  } catch (error) {
    console.error("Connecting Cloudinary failed", error);
    return done(error instanceof UnknownCloudError ? "unknown_cloud" : "failed");
  }
});
