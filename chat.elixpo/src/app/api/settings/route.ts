import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";

interface Row {
  custom_instructions: string | null;
  memory_enabled: number;
}

const load = async (id: string) =>
  (await getDb()).prepare("SELECT custom_instructions, memory_enabled FROM users WHERE id = ?").bind(id).first<Row>();

const view = (row: Row | null) => ({
  customInstructions: row?.custom_instructions ?? "",
  memoryEnabled: Boolean(row?.memory_enabled ?? 1),
});

export const GET = withUser(async (_request, user) => json(view(await load(user.id))));

export const PATCH = withUser(async (request, user) => {
  const next = { ...view(await load(user.id)), ...(await readJson(request)) };
  await (await getDb())
    .prepare("UPDATE users SET custom_instructions = ?, memory_enabled = ? WHERE id = ?")
    .bind(text(next.customInstructions, "Instructions", 4000, false) || null, next.memoryEnabled ? 1 : 0, user.id)
    .run();
  return json(view(await load(user.id)));
});
