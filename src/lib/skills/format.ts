/**
 * The SKILL.md format, shared with Crumb: front matter with a name and a
 * description, then Markdown. Everything here may come from a stranger, so
 * nothing is executed or resolved: front matter is read as plain text.
 */
import { HttpError } from "@/lib/server/http";

export const SKILL_FILE = "SKILL.md";
/** Crumb refuses a larger SKILL.md. */
export const MAX_SKILL_BYTES = 64 * 1024;
export const MAX_FILE_BYTES = 128 * 1024;
export const MAX_FILES = 40;
export const MAX_TOTAL_BYTES = 512 * 1024;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;

export interface SkillFile {
  path: string;
  content: string;
}
export interface ParsedSkill {
  name: string;
  description: string;
  body: string;
}

const bad = (message: string) => new HttpError(400, message, "bad_skill");
const bytesOf = (value: string) => new TextEncoder().encode(value).length;

export const isSkillName = (value: string) => value.length <= MAX_NAME && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(value);

/** "Résumé helper" becomes "resume-helper". */
export const toSkillName = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, MAX_NAME)
    .replace(/^-+|-+$/g, "");

/** One line without control characters, so a description cannot pose as part of the prompt. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
const oneLine = (value: string) => value.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

function split(text: string): { front: string[]; body: string } {
  const lines = text.replace(/^\ufeff/, "").split(/\r\n|\r|\n/);
  if (lines[0]?.trimEnd() !== "---") {
    throw bad("SKILL.md must start with a block between two --- lines that gives a name and a description.");
  }
  const end = lines.findIndex((line, index) => index > 0 && line.trimEnd() === "---");
  if (end === -1) throw bad("The first block of SKILL.md is not closed with a --- line.");
  return {
    front: lines.slice(1, end),
    body: lines
      .slice(end + 1)
      .join("\n")
      .trim(),
  };
}

/** Each top-level key with its lines. Nested values stay with their key. */
function entries(front: string[]): { key: string; lines: string[] }[] {
  const out: { key: string; lines: string[] }[] = [];
  for (const line of front) {
    const key = /^([A-Za-z_][\w-]*)\s*:(?:\s|$)/.exec(line)?.[1];
    if (key) out.push({ key: key.toLowerCase(), lines: [line] });
    else if (/^(\s|-|#|$)/.test(line)) out[out.length - 1]?.lines.push(line);
    else throw bad(`This line at the top of SKILL.md is not "key: value": ${oneLine(line).slice(0, 80)}`);
  }
  return out;
}

function scalar(lines: string[]): string {
  const first = lines[0].slice(lines[0].indexOf(":") + 1).trim();
  const rest = lines.slice(1).map((line) => line.trim());
  if (/^[|>][+-]?\d?(\s+#.*)?$/.test(first)) return oneLine(rest.join(" "));
  const joined = oneLine([first, ...rest.filter((line) => !line.startsWith("#"))].join(" "));
  const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(joined);
  if (quoted) return oneLine(quoted[1].replace(/\\(.)/g, (_, c: string) => (c === "n" || c === "t" ? " " : c)));
  const single = /^'((?:[^']|'')*)'/.exec(joined);
  if (single) return single[1].replaceAll("''", "'");
  if (/^[&*!{["'%@`]/.test(joined)) throw bad("Write the name and description in SKILL.md as plain text.");
  return joined.replace(/\s+#.*$/, "");
}

export function parseSkill(text: string): ParsedSkill {
  if (bytesOf(text) > MAX_SKILL_BYTES) throw bad("SKILL.md is over 64 KB. Move detail to other files.");
  const { front, body } = split(text);
  const all = entries(front);
  const value = (key: string) => {
    const found = all.filter((entry) => entry.key === key);
    if (found.length > 1) throw bad(`SKILL.md gives ${key} twice.`);
    return found[0] ? scalar(found[0].lines) : "";
  };
  const name = value("name");
  const description = value("description");
  if (!isSkillName(name)) {
    throw bad("The name in SKILL.md must be small letters, digits and single dashes, at most 64 characters.");
  }
  if (!description) throw bad("SKILL.md needs a description that says when to use the skill.");
  if (description.length > MAX_DESCRIPTION) throw bad(`The description is over ${MAX_DESCRIPTION} characters.`);
  if (!body) throw bad("SKILL.md has no instructions after its first block.");
  return { name, description, body };
}

/** Writes SKILL.md. Other front matter of an existing file is kept. */
export function writeSkill(input: ParsedSkill, existing?: string): string {
  if (!isSkillName(input.name)) throw bad("A name has small letters, digits and single dashes, at most 64 characters.");
  const kept = existing
    ? entries(split(existing).front)
        .filter((entry) => entry.key !== "name" && entry.key !== "description")
        .flatMap((entry) => entry.lines)
    : [];
  // JSON strings are valid YAML, so any text is safe here.
  const description = JSON.stringify(oneLine(input.description));
  const text = ["---", `name: ${input.name}`, `description: ${description}`, ...kept, "---", "", input.body.trim(), ""];
  return text.join("\n");
}

/** A path inside the skill's folder, or an error. */
export function safePath(path: string): string {
  const parts = path.split("/");
  const wrong =
    !path ||
    path.length > 200 ||
    path.includes("\\") ||
    path.includes(":") ||
    // biome-ignore lint/suspicious/noControlCharactersInRegex: they are refused
    /[\u0000-\u001f\u007f]/.test(path) ||
    parts.some((part) => part === "" || part === "." || part === "..");
  if (wrong) throw bad(`A file in this skill has a path that is not allowed: ${oneLine(path).slice(0, 80)}`);
  return path;
}

/** Checks a whole skill and returns what is stored. */
export function checkFiles(files: SkillFile[]): { skill: ParsedSkill; files: SkillFile[] } {
  if (files.length > MAX_FILES) throw bad(`A skill can have at most ${MAX_FILES} files.`);
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    const key = safePath(file.path).toLowerCase();
    if (seen.has(key)) throw bad(`Two files share the path ${file.path}.`);
    seen.add(key);
    const size = bytesOf(file.content);
    if (size > MAX_FILE_BYTES) throw bad(`${file.path} is over ${MAX_FILE_BYTES / 1024} KB.`);
    total += size;
  }
  if (total > MAX_TOTAL_BYTES) throw bad(`A skill can be at most ${MAX_TOTAL_BYTES / 1024} KB in all.`);
  const main = files.find((file) => file.path === SKILL_FILE);
  if (!main) throw bad("There is no SKILL.md in this folder.");
  return { skill: parseSkill(main.content), files };
}
