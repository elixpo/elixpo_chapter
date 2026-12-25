import { runPrepared } from "@/lib/chat/turn";
import { errorResponse } from "@/lib/server/http";

/**
 * Called by the turn's Durable Object, never by a browser. It has no session: it
 * takes the id of a run its owner has already asked for, works once, and the id
 * is unknown to anyone else until then. See runPrepared.
 */
export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    return await runPrepared((await context.params).id);
  } catch (error) {
    return errorResponse(error);
  }
}
