import { getSessionUser } from "@/lib/auth/session";
import { getPlan } from "@/lib/billing/usage";
import { sandboxesOn } from "@/lib/sandbox/client";
import { errorResponse, json } from "@/lib/server/http";

export async function GET(request: Request) {
  try {
    const user = await getSessionUser(request.headers.get("cookie"));
    if (!user) return json({ user: null });
    const plan = await getPlan(user.id);
    return json({ user: { ...user, plan: plan.id, packs: plan.packs, video: plan.video, code: await sandboxesOn() } });
  } catch (error) {
    return errorResponse(error);
  }
}
