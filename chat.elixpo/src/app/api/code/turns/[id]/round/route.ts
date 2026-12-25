import { roundOf } from "@/lib/code/rooms";
import { constantTimeEqual } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { json } from "@/lib/server/http";

/** Called by the turn's Durable Object, never by a browser. */
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { CRON_SECRET } = await getEnv();
  const given = request.headers.get("authorization") ?? "";
  if (!CRON_SECRET || !constantTimeEqual(given, `Bearer ${CRON_SECRET}`)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }
  return roundOf((await context.params).id);
}
