import { HttpError } from "@/lib/server/http";
import { readZip, writeZip, ZipError } from "@/lib/zip";
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, SKILL_FILE, type SkillFile } from "./format";
import { isBinaryName } from "./github";

export const MAX_UPLOAD = 2 * 1024 * 1024;
const bad = (message: string) => new HttpError(400, message, "bad_skill");
const JUNK = /(^|\/)(__MACOSX|\.git|\.DS_Store|node_modules)(\/|$)/;

const asText = (data: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return null;
  }
};

/** Reads an uploaded SKILL.md, or a zip that holds exactly one skill at any depth. */
export async function readUpload(bytes: Uint8Array): Promise<{ files: SkillFile[]; skipped: string[] }> {
  if (bytes.length > MAX_UPLOAD) throw new HttpError(413, "That file is over 2 MB.", "too_large");
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    const content = asText(bytes);
    if (content === null) throw bad("Upload a SKILL.md file or a zip of a skill's folder.");
    return { files: [{ path: SKILL_FILE, content }], skipped: [] };
  }
  const skipped: string[] = [];
  let entries: Awaited<ReturnType<typeof readZip>>;
  try {
    entries = await readZip(
      bytes,
      { files: MAX_FILES, fileBytes: MAX_FILE_BYTES, totalBytes: MAX_TOTAL_BYTES },
      (path) => {
        if (JUNK.test(path)) return false;
        if (isBinaryName(path)) skipped.push(path);
        return !isBinaryName(path);
      },
    );
  } catch (error) {
    if (error instanceof ZipError) throw bad(error.message);
    throw error;
  }
  const mains = entries.filter(({ path }) => path === SKILL_FILE || path.endsWith(`/${SKILL_FILE}`));
  if (!mains.length) throw bad("There is no SKILL.md in that zip.");
  if (mains.length > 1) throw bad(`That zip holds ${mains.length} skills. Upload one at a time.`);
  const root = mains[0].path.slice(0, -SKILL_FILE.length);
  const files: SkillFile[] = [];
  for (const { path, data } of entries) {
    if (!path.startsWith(root)) continue;
    const content = asText(data);
    if (content === null) skipped.push(path);
    else files.push({ path: path.slice(root.length), content });
  }
  return { files, skipped: skipped.filter((path) => path.startsWith(root)).map((path) => path.slice(root.length)) };
}

/** The folder Crumb keeps a project's own skills in. */
export const crumbFolder = (name: string) => `skills/local/${name}`;

export const exportSkill = (name: string, files: SkillFile[]) =>
  writeZip(files.map((file) => ({ path: `${crumbFolder(name)}/${file.path}`, data: file.content })));
