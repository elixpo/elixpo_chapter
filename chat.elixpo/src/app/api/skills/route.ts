import { HttpError, json, rateLimit, readJson, text, withUser } from "@/lib/server/http";
import { importFromGitHub } from "@/lib/skills/github";
import { readSkillForm } from "@/lib/skills/request";
import { activeSkills, createSkill, listSkills } from "@/lib/skills/store";
import { MAX_UPLOAD, readUpload } from "@/lib/skills/upload";

/** Every skill, or with `active=1` only those on for a chat (in `project`, if given). */
export const GET = withUser(async (request, user) => {
  const search = new URL(request.url).searchParams;
  const project = search.get("project");
  return json({ skills: await (search.has("active") ? activeSkills(user.id, project) : listSkills(user.id)) });
});

/** Adds a skill from a form, a file or a GitHub folder. It starts switched off. */
export const POST = withUser(async (request, user) => {
  await rateLimit(`skills:${user.id}`, 20, 600);
  if (request.headers.get("content-type")?.startsWith("multipart/form-data")) {
    const length = Number(request.headers.get("content-length"));
    if (length > MAX_UPLOAD + 10_000) throw new HttpError(413, "That file is over 2 MB.", "too_large");
    const file = (await request.formData()).get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Choose a file.", "bad_request");
    if (file.size > MAX_UPLOAD) throw new HttpError(413, "That file is over 2 MB.", "too_large");
    const { files, skipped } = await readUpload(new Uint8Array(await file.arrayBuffer()));
    return json({ skill: await createSkill(user.id, { files, source: "upload" }), skipped }, { status: 201 });
  }
  const body = await readJson(request);
  if (body.github !== undefined) {
    const { files, skipped, sourceUrl, sourceCommit } = await importFromGitHub(text(body.github, "Address", 500));
    const skill = await createSkill(user.id, { files, source: "github", sourceUrl, sourceCommit });
    return json({ skill, skipped }, { status: 201 });
  }
  const skill = await createSkill(user.id, { files: readSkillForm(body), source: "written" });
  return json({ skill, skipped: [] }, { status: 201 });
});
