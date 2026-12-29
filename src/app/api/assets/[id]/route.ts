import { getSessionUser } from "@/lib/auth/session";
import { getEnv } from "@/lib/server/env";
import { errorResponse, HttpError, withUser } from "@/lib/server/http";
import { type AssetRow, deleteAsset, openAsset, parseRange } from "@/lib/server/storage";

/** Files load for their owner, and for anyone when shown in a shared chat or a published document. */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await context.params;
    const env = await getEnv();
    const user = await getSessionUser(request.headers.get("cookie"));
    const row = await env.DB.prepare(
      // A branched chat shows files that were made in the chat it came from.
      `SELECT a.*, COALESCE(c.is_shared, 0) OR EXISTS (
           SELECT 1 FROM conversations b JOIN messages m ON m.conversation_id = b.id
            WHERE b.user_id = a.user_id AND b.is_shared = 1 AND b.branched_from IS NOT NULL AND m.hidden = 0
              AND instr(m.parts, '"id":"' || a.id || '"') > 0)
         OR EXISTS (
           SELECT 1 FROM published p
             JOIN artifacts d ON d.id = p.artifact_id AND d.kind = 'markdown'
             JOIN artifact_versions v ON v.artifact_id = p.artifact_id AND v.version = p.version
            WHERE p.user_id = a.user_id AND p.taken_down_at IS NULL
              AND instr(v.content, '/api/assets/' || a.id) > 0) AS shared FROM assets a
         LEFT JOIN conversations c ON c.id = a.conversation_id WHERE a.id = ?`,
    )
      .bind(id)
      .first<AssetRow & { shared: number }>();
    if (!row || (row.user_id !== user?.id && !(row.shared && row.origin === "generated"))) {
      throw new HttpError(404, "That file does not exist.", "not_found");
    }
    const range = parseRange(request.headers.get("range"), row.size);
    if (range === "invalid") {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${row.size}` } });
    }
    const file = await openAsset(row, range ?? undefined);
    const headers = new Headers({
      "Content-Type": row.mime === "text/plain" ? "text/plain; charset=utf-8" : row.mime,
      "Cache-Control": "private, max-age=86400",
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    });
    if (new URL(request.url).searchParams.has("download")) {
      headers.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`);
    }
    if (range && file.status === 206) {
      headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${row.size}`);
      headers.set("Content-Length", String(range.length));
      return new Response(file.body, { status: 206, headers });
    }
    headers.set("Content-Length", String(row.size));
    return new Response(file.body, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export const DELETE = withUser<{ id: string }>(async (_request, user, { id }) => {
  await deleteAsset(user.id, id);
  return new Response(null, { status: 204 });
});
