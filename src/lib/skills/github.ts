import { HttpError } from "@/lib/server/http";
import { MAX_FILE_BYTES, MAX_FILES, MAX_TOTAL_BYTES, SKILL_FILE, type SkillFile, safePath } from "./format";

const MAX_FOLDERS = 12;
const bad = (message: string) => new HttpError(400, message, "bad_source");

export interface GitHubFolder {
  owner: string;
  repo: string;
  ref: string;
  path: string;
}

/** Reads a github.com link to a repository, a folder or a SKILL.md. Any other address is refused. */
export function parseGitHubUrl(value: string): GitHubFolder {
  const help = "Paste a link to a folder on github.com, such as https://github.com/owner/repo/tree/main/skills/name.";
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw bad(help);
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password) {
    throw bad(help);
  }
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    throw bad(help);
  }
  const [owner = "", name = "", view, ref = "HEAD", ...rest] = parts;
  const repo = name.replace(/\.git$/, "");
  const plain = /^[\w.-]{1,100}$/;
  if (!plain.test(owner) || !plain.test(repo) || /^\.+$/.test(owner) || /^\.+$/.test(repo)) throw bad(help);
  if (view !== undefined && view !== "tree" && view !== "blob") throw bad(help);
  if (!/^[\w.-]{1,200}$/.test(ref) || ref.includes("..")) throw bad(help);
  if (view === "blob" && rest.pop() !== SKILL_FILE) throw bad("Link to the skill's folder or its SKILL.md file.");
  const path = rest.join("/");
  if (path) safePath(path);
  return { owner, repo, ref, path };
}

async function get(url: string, accept: string, signal: AbortSignal): Promise<Response> {
  // Only addresses built below are fetched, and a redirect is never followed.
  const response = await fetch(url, {
    redirect: "manual",
    signal,
    headers: { "User-Agent": "ElixpoChat/3.0", Accept: accept },
  });
  if (response.ok) return response;
  if (response.status === 403 || response.status === 429) {
    throw new HttpError(503, "GitHub is limiting requests right now. Try later, or upload the folder as a zip.");
  }
  if (response.status >= 300 && response.status < 400) throw bad("That repository has moved. Use its new address.");
  throw bad("That folder was not found. The repository must be public.");
}

async function readText(response: Response, max: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let out = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return out + decoder.decode();
      size += value.byteLength;
      if (size > max) throw bad("A file in that folder is too large.");
      out += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof TypeError) return null;
    throw error;
  }
}

interface Entry {
  name: string;
  path: string;
  type: string;
  size: number;
}

/** Downloads a skill folder at one commit. Pictures and other binary files are left out and named. */
export async function importFromGitHub(value: string) {
  const { owner, repo, ref, path } = parseGitHubUrl(value);
  const signal = AbortSignal.timeout(25_000);
  const encoded = (p: string) => p.split("/").map(encodeURIComponent).join("/");
  const api = `https://api.github.com/repos/${owner}/${repo}`;
  const commit = (
    (await readText(await get(`${api}/commits/${ref}`, "application/vnd.github.sha", signal), 200)) ?? ""
  ).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw bad("GitHub did not say which commit that is.");

  const list = async (folder: string): Promise<Entry[]> => {
    const at = folder ? `/${encoded(folder)}` : "";
    const response = await get(`${api}/contents${at}?ref=${commit}`, "application/vnd.github+json", signal);
    const body = JSON.parse((await readText(response, 2_000_000)) ?? "null") as unknown;
    if (!Array.isArray(body)) throw bad("That address is a file, not a folder.");
    return body as Entry[];
  };

  const top = await list(path);
  if (!top.some((entry) => entry.name === SKILL_FILE && entry.type === "file")) {
    throw bad("There is no SKILL.md in that folder. Link to the folder that holds it.");
  }
  // At the top of a repository only the skill itself is taken, not the whole project.
  const queue = path
    ? [top]
    : [top.filter((e) => e.name === SKILL_FILE || /^(references|assets|scripts)$/.test(e.name))];
  const found: Entry[] = [];
  for (let folders = 1; queue.length; ) {
    for (const entry of queue.shift() ?? []) {
      safePath(entry.path);
      if (path && !entry.path.startsWith(`${path}/`)) throw bad("GitHub returned a file outside that folder.");
      if (entry.type === "dir") {
        if (++folders > MAX_FOLDERS) throw bad(`That skill has more than ${MAX_FOLDERS} folders.`);
        queue.push(await list(entry.path));
      } else if (entry.type === "file") found.push(entry);
    }
    if (found.length > MAX_FILES) throw bad(`That skill has more than ${MAX_FILES} files.`);
  }
  // Listed sizes are only an early check: the limit is applied again to what arrives.
  if (found.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0) > MAX_TOTAL_BYTES * 4) {
    throw bad("That skill is too large.");
  }
  const files: SkillFile[] = [];
  const skipped: string[] = [];
  let left = MAX_TOTAL_BYTES;
  for (const entry of found) {
    const name = path ? entry.path.slice(path.length + 1) : entry.path;
    if (isBinaryName(name)) {
      skipped.push(name);
      continue;
    }
    const raw = `https://raw.githubusercontent.com/${owner}/${repo}/${commit}/${encoded(entry.path)}`;
    const content = await readText(await get(raw, "text/plain", signal), Math.min(MAX_FILE_BYTES, left));
    if (content === null) skipped.push(name);
    else {
      left -= content.length;
      files.push({ path: name, content });
    }
  }
  const sourceUrl = `https://github.com/${owner}/${repo}/tree/${commit}${path ? `/${encoded(path)}` : ""}`;
  return { files, skipped, sourceUrl, sourceCommit: commit };
}

export const isBinaryName = (path: string) =>
  /\.(png|jpe?g|gif|webp|ico|bmp|mp[34]|wav|webm|mov|pdf|zip|gz|tar|7z|ttf|otf|woff2?|docx|xlsx|pptx|exe|dll|so|dylib|wasm|pyc|bin)$/i.test(
    path,
  );
