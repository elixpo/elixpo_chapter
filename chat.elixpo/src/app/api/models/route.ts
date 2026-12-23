import { getModels, recentChanges } from "@/lib/models/registry";
import { errorResponse, json } from "@/lib/server/http";

export async function GET() {
  try {
    const [models, changes] = await Promise.all([getModels(), recentChanges()]);
    return json({ models, changes }, { headers: { "Cache-Control": "public, max-age=300" } });
  } catch (error) {
    return errorResponse(error);
  }
}
