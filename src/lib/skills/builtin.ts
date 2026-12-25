import folders from "./builtin.json";
import { parseSkill, SKILL_FILE, type SkillFile } from "./format";

/** The skills in the `skills` folder. `npm run skills:build` copies them into builtin.json. */
export const BUILTIN: Record<string, { name: string; description: string; files: SkillFile[] }> = Object.fromEntries(
  Object.entries(folders as unknown as Record<string, Record<string, string>>).map(([folder, texts]) => {
    const files = Object.entries(texts).map(([path, content]) => ({ path, content }));
    const { name, description } = parseSkill(texts[SKILL_FILE]);
    // No random id has a dot, so these can never clash with a person's skill.
    return [`builtin.${folder}`, { name, description, files }];
  }),
);

export const isBuiltin = (id: string) => Object.hasOwn(BUILTIN, id);
