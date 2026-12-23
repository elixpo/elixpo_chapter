import { nanoid } from "nanoid";
import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";

export const GET = withUser(async (_request, user) => {
  const { results } = await (await getDb())
    .prepare("SELECT id, content, source, created_at FROM memories WHERE user_id = ? ORDER BY created_at DESC")
    .bind(user.id)
    .all();
  return json({ memories: results });
});

export const POST = withUser(async (request, user) => {
  const memory = {
    id: nanoid(),
    content: text((await readJson(request)).content, "Memory", 500),
    source: "user",
    created_at: Date.now(),
  };
  await (await getDb())
    .prepare("INSERT INTO memories (id, user_id, content, source, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(memory.id, user.id, memory.content, memory.source, memory.created_at)
    .run();
  return json({ memory }, { status: 201 });
});

export const DELETE = withUser(async (_request, user) => {
  await (await getDb()).prepare("DELETE FROM memories WHERE user_id = ?").bind(user.id).run();
  return new Response(null, { status: 204 });
});
