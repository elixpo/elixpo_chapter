import { cookie } from "@/lib/auth/session";
import { isCloudName, startConnection } from "@/lib/server/cloudinary-connection";
import { withUser } from "@/lib/server/http";

export const GET = withUser(async (request, user) => {
  const url = new URL(request.url);
  const typed = url.searchParams.get("cloud_name")?.trim();
  const { url: location, state } = await startConnection(url.origin);
  // The user id ties the answer to the account that asked, not to whoever is signed in later.
  const pending = JSON.stringify({ state, userId: user.id, cloudName: isCloudName(typed) ? typed : undefined });
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      "Set-Cookie": cookie("elixpo_cloudinary", pending, 600, url.protocol === "https:"),
    },
  });
});
