import { deleteSession, listTurns, requireSession, turnView, viewSession } from "@/lib/code/sessions";
import { getDb } from "@/lib/server/env";
import { json, readJson, text, withUser } from "@/lib/server/http";

type Params = { id: string };

export const GET = withUser<Params>(async (_request, user, { id }) => {
  const session = await viewSession(user.id, id);
  return json({ session, turns: (await listTurns(id)).map(turnView) });
});

export const PATCH = withUser<Params>(async (request, user, { id }) => {
  await requireSession(user.id, id);
  const title = text((await readJson(request)).title, "Name", 120);
  await (await getDb()).prepare("UPDATE code_sessions SET title = ? WHERE id = ?").bind(title, id).run();
  return json({ session: await viewSession(user.id, id) });
});

export const DELETE = withUser<Params>(async (_request, user, { id }) => {
  await deleteSession(await requireSession(user.id, id));
  return new Response(null, { status: 204 });
});
