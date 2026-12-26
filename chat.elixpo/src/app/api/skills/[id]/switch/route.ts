import { json, readJson, text, withUser } from "@/lib/server/http";
import { getSkill, switchSkill } from "@/lib/skills/store";

type P = { id: string };

/** On or off for every chat, or for one project when `project_id` is given. */
export const PUT = withUser<P>(async (request, user, { id }) => {
  const body = await readJson(request);
  await switchSkill(user.id, id, body.on === true, text(body.project_id, "Project", 64, false) || null);
  const { files: _files, body: _body, ...skill } = await getSkill(user.id, id);
  return json({ skill });
});
