import { listConversations, requireProject } from "@/lib/chat/db";
import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";
import { type AssetRow, assetRef } from "@/lib/server/storage";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) => {
  const project = await requireProject(user.id, id);
  const files = await (await getDb())
    .prepare("SELECT * FROM assets WHERE project_id = ? AND user_id = ? AND origin = 'upload' ORDER BY created_at")
    .bind(id, user.id)
    .all<AssetRow>();
  return json({
    project,
    chats: await listConversations(user.id, { projectId: id }),
    files: files.results.map(assetRef),
  });
});

export const PATCH = withUser<P>(async (request, user, { id }) => {
  const next = { ...(await requireProject(user.id, id)), ...(await readJson(request)) };
  await (await getDb())
    .prepare("UPDATE projects SET name = ?, description = ?, instructions = ?, updated_at = ? WHERE id = ?")
    .bind(
      text(next.name, "Name", 80),
      text(next.description, "Description", 300, false),
      text(next.instructions, "Instructions", 8000, false),
      Date.now(),
      id,
    )
    .run();
  return json({ project: await requireProject(user.id, id) });
});

/** Chats and files stay with the user; they just leave the project. */
export const DELETE = withUser<P>(async (_request, user, { id }) => {
  await requireProject(user.id, id);
  await (await getDb()).prepare("DELETE FROM projects WHERE id = ?").bind(id).run();
  return new Response(null, { status: 204 });
});
