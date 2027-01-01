import { cleanPreferences, parsePreferences } from "@/lib/chat/preferences";
import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";

interface Row {
  custom_instructions: string | null;
  memory_enabled: number;
  preferences: string | null;
}

const load = async (id: string) =>
  (await getDb())
    .prepare("SELECT custom_instructions, memory_enabled, preferences FROM users WHERE id = ?")
    .bind(id)
    .first<Row>();

const view = (row: Row | null) => ({
  customInstructions: row?.custom_instructions ?? "",
  memoryEnabled: Boolean(row?.memory_enabled ?? 1),
  preferences: parsePreferences(row?.preferences),
});

export const GET = withUser(async (_request, user) => json(view(await load(user.id))));

export const PATCH = withUser(async (request, user) => {
  const current = view(await load(user.id));
  const change = await readJson<Record<string, unknown>>(request);
  const next = {
    ...current,
    ...change,
    // One preference can be sent on its own.
    preferences: { ...current.preferences, ...((change.preferences as object) ?? {}) },
  };
  await (await getDb())
    .prepare("UPDATE users SET custom_instructions = ?, memory_enabled = ?, preferences = ? WHERE id = ?")
    .bind(
      text(next.customInstructions, "Instructions", 4000, false) || null,
      next.memoryEnabled ? 1 : 0,
      JSON.stringify(cleanPreferences(next.preferences)),
      user.id,
    )
    .run();
  return json(view(await load(user.id)));
});
