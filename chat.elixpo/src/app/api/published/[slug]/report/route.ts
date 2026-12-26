import { isSlug } from "@/lib/publish/read";
import { reportPublished } from "@/lib/publish/store";
import { REPORT_REASONS } from "@/lib/publish/types";
import { hmacSha256Hex } from "@/lib/server/crypto";
import { getEnv } from "@/lib/server/env";
import { assertSameOrigin, errorResponse, HttpError, rateLimit, readJson, text } from "@/lib/server/http";

/** Open to everyone. Limited per visitor and per page, and the visitor's address is only used as a keyed hash. */
export async function POST(request: Request, context: { params: Promise<{ slug: string }> }) {
  try {
    assertSameOrigin(request);
    const { slug } = await context.params;
    if (!isSlug(slug)) throw new HttpError(404, "Nothing is published here.", "not_found");
    const env = await getEnv();
    const day = new Date().toISOString().slice(0, 10);
    const address = request.headers.get("cf-connecting-ip") ?? "unknown";
    const visitor = await hmacSha256Hex(env.MODERATION_SECRET ?? env.CRON_SECRET ?? "report", `${day}:${address}`);
    await rateLimit(`report:${visitor.slice(0, 24)}`, 5, 3600);
    await rateLimit(`reports:${slug}`, 40, 3600);
    const body = await readJson(request);
    const reason = text(body.reason, "Reason", 40);
    if (!Object.hasOwn(REPORT_REASONS, reason)) throw new HttpError(400, "Choose a reason.", "bad_request");
    await reportPublished(slug, reason, text(body.note, "Note", 2000, false));
    return new Response(null, { status: 204 });
  } catch (error) {
    return errorResponse(error);
  }
}
