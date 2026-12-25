import { download, platformAccount } from "@/lib/server/cloudinary";
import { errorResponse, HttpError } from "@/lib/server/http";
import { parseRange } from "@/lib/server/storage";
import { findShow } from "@/lib/shows";

/** An episode's recording ("audio") or one of its pictures (0 to 4). Public. */
export async function GET(request: Request, context: { params: Promise<{ id: string; file: string }> }) {
  try {
    const { id, file } = await context.params;
    const show = await findShow(id);
    const stored = file === "audio" ? show?.audio : /^\d$/.test(file) ? show?.images[Number(file)] : undefined;
    if (!stored) throw new HttpError(404, "That file does not exist.", "not_found");

    const range = parseRange(request.headers.get("range"), stored.size);
    if (range === "invalid") {
      return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${stored.size}` } });
    }
    const { cloudName, apiSecret } = await platformAccount();
    const response = await download(
      { cloudName, type: file === "audio" ? "video" : "image", key: stored.key, secret: apiSecret },
      range ?? undefined,
    );
    if (!response.ok) throw new Error(`Show file ${id}/${file}: HTTP ${response.status}`);
    const headers = new Headers({
      "Content-Type": stored.mime,
      "Cache-Control": "public, max-age=31536000, immutable",
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
    });
    if (range && response.status === 206) {
      headers.set("Content-Range", `bytes ${range.offset}-${range.offset + range.length - 1}/${stored.size}`);
      headers.set("Content-Length", String(range.length));
      return new Response(response.body, { status: 206, headers });
    }
    headers.set("Content-Length", String(stored.size));
    return new Response(response.body, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
