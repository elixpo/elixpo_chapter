import { json, readJson, withUser } from "@/lib/server/http";
import { readSkillForm } from "@/lib/skills/request";
import { deleteSkill, getSkill, updateSkill } from "@/lib/skills/store";

type P = { id: string };

export const GET = withUser<P>(async (_request, user, { id }) => json({ skill: await getSkill(user.id, id) }));

export const PUT = withUser<P>(async (request, user, { id }) => {
  const { files } = await getSkill(user.id, id);
  return json({ skill: await updateSkill(user.id, id, readSkillForm(await readJson(request), files)) });
});

export const DELETE = withUser<P>(async (_request, user, { id }) => {
  await deleteSkill(user.id, id);
  return new Response(null, { status: 204 });
});
