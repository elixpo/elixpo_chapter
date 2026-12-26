import { endSession } from "@/lib/auth/session";
import { withUser } from "@/lib/server/http";

export const POST = withUser(async (request) => {
  return new Response(null, {
    status: 204,
    headers: { "Set-Cookie": await endSession(request.headers.get("cookie")) },
  });
});
