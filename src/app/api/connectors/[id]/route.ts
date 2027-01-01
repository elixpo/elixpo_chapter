import { getConnector } from "@/lib/connectors/store";
import { getDb } from "@/lib/server/env";
import { HttpError, json, readJson, withUser } from "@/lib/server/http";

export const PATCH = withUser<{ id: string }>(async (request, user, { id }) => {
  const { enabled } = await readJson(request);
  if (typeof enabled !== "boolean") throw new HttpError(400, "Switch it on or off.", "bad_request");
  await getConnector(user.id, id);
  await (await getDb())
    .prepare("UPDATE connectors SET enabled = ? WHERE id = ? AND user_id = ?")
    .bind(enabled ? 1 : 0, id, user.id)
    .run();
  return json({ ok: true });
});

export const DELETE = withUser<{ id: string }>(async (_request, user, { id }) => {
  await (await getDb()).prepare("DELETE FROM connectors WHERE id = ? AND user_id = ?").bind(id, user.id).run();
  return json({ ok: true });
});
