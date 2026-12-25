import { ensureDocument, pageLabels, readPages } from "@/lib/documents/store";
import { json, withUser } from "@/lib/server/http";
import { getAsset } from "@/lib/server/storage";

/** One page of a file, with the names of all its pages when `labels` is asked for. */
export const GET = withUser<{ id: string }>(async (request, user, { id }) => {
  const document = await ensureDocument(await getAsset(user.id, id));
  const query = new URL(request.url).searchParams;
  const number = Math.min(Math.max(Math.trunc(Number(query.get("page"))) || 1, 1), document.pages);
  const [[page], labels] = await Promise.all([
    readPages(user.id, id, number, number),
    query.has("labels") ? pageLabels(user.id, id) : undefined,
  ]);
  return json({ unit: document.unit, pages: document.pages, note: document.note, page, labels });
});
