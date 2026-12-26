import { HttpError, text } from "@/lib/server/http";
import { MAX_FILES, SKILL_FILE, type SkillFile, toSkillName, writeSkill } from "./format";

/** Turns the editor's fields into files. `existing` keeps other front matter, and other files unless new ones are sent. */
export function readSkillForm(body: Record<string, unknown>, existing: SkillFile[] = []): SkillFile[] {
  const main = writeSkill(
    {
      name: toSkillName(text(body.name, "Name", 100)),
      description: text(body.description, "Description", 1024),
      body: text(body.body, "Instructions", 60_000),
    },
    existing.find((file) => file.path === SKILL_FILE)?.content,
  );
  const others = Array.isArray(body.files) ? body.files : existing;
  if (others.length > MAX_FILES) throw new HttpError(400, `A skill can have at most ${MAX_FILES} files.`, "bad_skill");
  return [
    { path: SKILL_FILE, content: main },
    ...others.flatMap((file) =>
      file && typeof file.path === "string" && typeof file.content === "string" && file.path !== SKILL_FILE
        ? [{ path: file.path, content: file.content }]
        : [],
    ),
  ];
}
