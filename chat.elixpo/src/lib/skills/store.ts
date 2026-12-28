import { nanoid } from "nanoid";
import { requireProject } from "@/lib/chat/db";
import { getDb } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { BUILTIN, isBuiltin } from "./builtin";
import { checkFiles, parseSkill, type SkillFile } from "./format";
import { type SkillCard, type SkillDetails, type SkillSource, skillTitle } from "./types";

const MAX_SKILLS = 100;

interface SkillRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  source: Exclude<SkillSource, "builtin">;
  source_url: string | null;
  source_commit: string | null;
  updated_at: number;
}
interface SwitchRow {
  skill_id: string;
  project_id: string | null;
}

const missing = () => new HttpError(404, "That skill does not exist.", "not_found");

function card(row: SkillRow, switches: SwitchRow[]): SkillCard {
  const mine = switches.filter((s) => s.skill_id === row.id);
  return {
    id: row.id,
    name: row.name,
    title: skillTitle(row.name),
    description: row.description,
    source: row.source,
    sourceUrl: row.source_url,
    sourceCommit: row.source_commit,
    on: mine.some((s) => s.project_id === null),
    projects: mine.flatMap((s) => (s.project_id ? [s.project_id] : [])),
    updatedAt: row.updated_at,
  };
}

const builtinRow = (id: string): SkillRow => ({
  id,
  user_id: "",
  name: BUILTIN[id].name,
  description: BUILTIN[id].description,
  source: "written",
  source_url: null,
  source_commit: null,
  updated_at: 0,
});
const builtinCard = (id: string, switches: SwitchRow[]): SkillCard => ({
  ...card(builtinRow(id), switches),
  source: "builtin",
  updatedAt: null,
});

async function switchesOf(userId: string): Promise<SwitchRow[]> {
  const { results } = await (await getDb())
    .prepare("SELECT skill_id, project_id FROM skill_switches WHERE user_id = ? ORDER BY created_at DESC")
    .bind(userId)
    .all<SwitchRow>();
  return results;
}

/** The person's own skills first, then the built-in ones. */
export async function listSkills(userId: string): Promise<SkillCard[]> {
  const [switches, { results }] = await Promise.all([
    switchesOf(userId),
    (await getDb())
      .prepare("SELECT * FROM skills WHERE user_id = ? ORDER BY updated_at DESC")
      .bind(userId)
      .all<SkillRow>(),
  ]);
  return [...results.map((row) => card(row, switches)), ...Object.keys(BUILTIN).map((id) => builtinCard(id, switches))];
}

/** Skills on for every chat plus those on for this project. A person's own skill hides a built-in one of that name. */
export async function activeSkills(userId: string, projectId: string | null): Promise<SkillCard[]> {
  const names = new Set<string>();
  return (await listSkills(userId)).filter((skill) => {
    if (!skill.on && !(projectId && skill.projects.includes(projectId))) return false;
    if (names.has(skill.name)) return false;
    names.add(skill.name);
    return true;
  });
}

/** Someone else's skill reads as missing. */
export async function getSkill(userId: string, id: string): Promise<SkillDetails> {
  const withBody = (card: SkillCard, files: SkillFile[]) => ({
    ...card,
    files,
    body: parseSkill(files[0].content).body,
  });
  if (isBuiltin(id)) return withBody(builtinCard(id, await switchesOf(userId)), BUILTIN[id].files);
  const db = await getDb();
  const row = await db.prepare("SELECT * FROM skills WHERE id = ? AND user_id = ?").bind(id, userId).first<SkillRow>();
  if (!row) throw missing();
  const { results } = await db
    .prepare("SELECT path, content FROM skill_files WHERE skill_id = ? ORDER BY path = 'SKILL.md' DESC, path")
    .bind(id)
    .all<SkillFile>();
  return withBody(
    card(row, await switchesOf(userId)),
    results.map(({ path, content }) => ({ path, content })),
  );
}

const insertFiles = (db: D1Database, id: string, files: SkillFile[]) =>
  files.map((file) =>
    db.prepare("INSERT INTO skill_files (skill_id, path, content) VALUES (?, ?, ?)").bind(id, file.path, file.content),
  );

async function requireFreeName(userId: string, name: string, except = "") {
  const taken = await (await getDb())
    .prepare("SELECT id FROM skills WHERE user_id = ? AND name = ? AND id <> ?")
    .bind(userId, name, except)
    .first();
  if (taken) throw new HttpError(409, `You already have a skill named ${name}. Rename one of them.`, "name_taken");
}

/** Saves a skill. It starts switched off, so its text can be read first. */
export async function createSkill(
  userId: string,
  input: { files: SkillFile[]; source: SkillRow["source"]; sourceUrl?: string; sourceCommit?: string },
): Promise<SkillDetails> {
  const { skill, files } = checkFiles(input.files);
  const db = await getDb();
  const count = await db
    .prepare("SELECT COUNT(*) AS n FROM skills WHERE user_id = ?")
    .bind(userId)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_SKILLS) {
    throw new HttpError(400, `You can keep ${MAX_SKILLS} skills. Delete one first.`, "too_many");
  }
  await requireFreeName(userId, skill.name);
  const id = nanoid(16);
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO skills (id, user_id, name, description, source, source_url, source_commit, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        userId,
        skill.name,
        skill.description,
        input.source,
        input.sourceUrl ?? null,
        input.sourceCommit ?? null,
        now,
        now,
      ),
    ...insertFiles(db, id, files),
  ]);
  return getSkill(userId, id);
}

export async function updateSkill(userId: string, id: string, input: SkillFile[]): Promise<SkillDetails> {
  if (isBuiltin(id)) throw new HttpError(400, "Built-in skills cannot be changed. Make a copy instead.", "builtin");
  await getSkill(userId, id);
  const { skill, files } = checkFiles(input);
  await requireFreeName(userId, skill.name, id);
  const db = await getDb();
  await db.batch([
    db
      .prepare("UPDATE skills SET name = ?, description = ?, updated_at = ? WHERE id = ? AND user_id = ?")
      .bind(skill.name, skill.description, Date.now(), id, userId),
    db.prepare("DELETE FROM skill_files WHERE skill_id = ?").bind(id),
    ...insertFiles(db, id, files),
  ]);
  return getSkill(userId, id);
}

export async function deleteSkill(userId: string, id: string): Promise<void> {
  if (isBuiltin(id)) throw new HttpError(400, "Built-in skills cannot be deleted. Switch it off instead.", "builtin");
  await getSkill(userId, id);
  const db = await getDb();
  await db.batch([
    db.prepare("DELETE FROM skill_switches WHERE skill_id = ? AND user_id = ?").bind(id, userId),
    db.prepare("DELETE FROM skills WHERE id = ? AND user_id = ?").bind(id, userId),
  ]);
}

/** Switches a skill on or off for every chat, or for one project. */
export async function switchSkill(userId: string, id: string, on: boolean, projectId: string | null): Promise<void> {
  await getSkill(userId, id);
  if (projectId) await requireProject(userId, projectId);
  const db = await getDb();
  await (on
    ? db
        .prepare(
          "INSERT INTO skill_switches (user_id, skill_id, project_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .bind(userId, id, projectId, Date.now())
    : db
        .prepare("DELETE FROM skill_switches WHERE user_id = ? AND skill_id = ? AND project_id IS ?")
        .bind(userId, id, projectId)
  ).run();
}
