import { refreshModels } from "@/lib/models/registry";
import { constantTimeEqual } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { errorResponse, json } from "@/lib/server/http";

/** Refreshes the model registry. Called by the scheduled worker, or by hand with the secret. */
export async function POST(request: Request) {
  const { CRON_SECRET } = await getEnv();
  const given = request.headers.get("authorization") ?? "";
  if (!CRON_SECRET || !constantTimeEqual(given, `Bearer ${CRON_SECRET}`)) {
    return json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    return json(await refreshModels());
  } catch (error) {
    return errorResponse(error);
  }
}
