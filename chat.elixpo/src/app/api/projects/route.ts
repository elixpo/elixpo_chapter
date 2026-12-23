import { nanoid } from "nanoid";
import { requireProject } from "@/lib/chat/db";
import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";

export const GET = withUser(async (_request, user) => {
  const { results } = await (await getDb())
    .prepare(
      `SELECT p.*, (SELECT COUNT(*) FROM conversations c WHERE c.project_id = p.id) AS chats,
              (SELECT COUNT(*) FROM assets a WHERE a.project_id = p.id AND a.origin = 'upload') AS files
         FROM projects p WHERE p.user_id = ? ORDER BY p.updated_at DESC`,
    )
    .bind(user.id)
    .all();
  return json({ projects: results });
});

export const POST = withUser(async (request, user) => {
  const body = await readJson(request);
  const id = nanoid(12);
  const now = Date.now();
  await (await getDb())
    .prepare(
      "INSERT INTO projects (id, user_id, name, description, instructions, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(
      id,
      user.id,
      text(body.name, "Name", 80),
      text(body.description, "Description", 300, false),
      text(body.instructions, "Instructions", 8000, false),
      now,
      now,
    )
    .run();
  return json({ project: await requireProject(user.id, id) }, { status: 201 });
});
