import { connectorKey } from "@/lib/connectors/store";
import { decryptSecret, encryptSecret } from "@/lib/server/crypto";
import { getDb, getEnv } from "@/lib/server/env";
import { HttpError } from "@/lib/server/http";
import { redact } from "./crumb-events";

/**
 * GitHub, spoken to only from here. The person's token never enters a sandbox:
 * private code is fetched here and handed over as an archive, and a pull request
 * is made here from the changed files.
 */

const NAME = /^[\w.-]{1,100}$/;
const MAX_ARCHIVE = 25 * 1024 * 1024;

/** Reads "owner/name" or a github.com address. The branch comes from a /tree/ address. */
export function parseRepo(value: string): { repo: string; branch: string | null } {
  const path = value.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "");
  const [owner, rawName, kind, ...rest] = path.split(/[?#]/)[0].split("/").filter(Boolean);
  const name = rawName?.replace(/\.git$/, "");
  const dots = /^\.+$/;
  if (!owner || !name || !NAME.test(owner) || !NAME.test(name) || dots.test(name) || dots.test(owner)) {
    throw new HttpError(400, "Enter a GitHub repository, such as owner/name.", "bad_repo");
  }
  const branch = kind === "tree" && rest.length ? checkBranch(decodeURIComponent(rest.join("/"))) : null;
  return { repo: `${owner}/${name}`, branch };
}

/** The rules of git-check-ref-format that matter, and no leading dash. */
export function checkBranch(value: string): string {
  const name = value.trim();
  const bad = /^[-/.]|\.\.|\/\/|\/\.|@\{|[\s~^:?*[\\]|\.lock(\/|$)|[/.]$|^@$/;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are refused
  if (!name || name.length > 200 || bad.test(name) || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new HttpError(400, "That is not a branch name Git accepts.", "bad_branch");
  }
  return name;
}

async function github(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<Response> {
  const base = (await getEnv()).GITHUB_API_URL || "https://api.github.com";
  try {
    return await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      redirect: "manual",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "elixpo-chat",
        ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new HttpError(502, "GitHub did not answer. Try again.", "github_failed");
  }
}

async function ask<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const response = await github(token, path, init);
  if (response.ok) return (await response.json()) as T;
  const answer = (await response.json().catch(() => null)) as { message?: unknown } | null;
  const said = typeof answer?.message === "string" ? redact(answer.message).slice(0, 200) : "";
  if (response.status === 401) {
    throw new HttpError(400, "GitHub no longer accepts your token. Connect again.", "github_reconnect");
  }
  if (response.status === 403 || response.status === 404) {
    throw new HttpError(
      400,
      init.method
        ? "Your GitHub token cannot write to this repository. It needs Contents and Pull requests, both read and write."
        : "Your GitHub account cannot open this repository.",
      "github_access",
    );
  }
  throw new HttpError(502, `GitHub could not do this${said ? `: ${said}` : "."}`, "github_failed");
}

const owned = (userId: string) => `github:${userId}`;

export async function connectGithub(userId: string, value: string): Promise<{ login: string }> {
  const token = value.trim();
  if (!/^(github_pat_|gh[a-z]_)\w{16,250}$/.test(token)) {
    throw new HttpError(400, "That does not look like a GitHub token. It starts with github_pat_.", "bad_token");
  }
  const key = await connectorKey();
  const response = await github(token, "/user");
  const user = response.ok ? ((await response.json()) as { login?: unknown }) : null;
  if (typeof user?.login !== "string") throw new HttpError(400, "GitHub did not accept that token.", "bad_token");
  const login = user.login.slice(0, 100);
  await (await getDb())
    .prepare(
      `INSERT INTO github_accounts (user_id, login, secret, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET login = excluded.login, secret = excluded.secret`,
    )
    .bind(userId, login, await encryptSecret(key, token, owned(userId)), Date.now())
    .run();
  return { login };
}

export async function githubLogin(userId: string): Promise<string | null> {
  const row = await (await getDb())
    .prepare("SELECT login FROM github_accounts WHERE user_id = ?")
    .bind(userId)
    .first<{ login: string }>();
  return row?.login ?? null;
}

export async function disconnectGithub(userId: string): Promise<void> {
  await (await getDb()).prepare("DELETE FROM github_accounts WHERE user_id = ?").bind(userId).run();
}

async function tokenOf(userId: string): Promise<string | null> {
  const row = await (await getDb())
    .prepare("SELECT secret FROM github_accounts WHERE user_id = ?")
    .bind(userId)
    .first<{ secret: string }>();
  return row ? decryptSecret(await connectorKey(), row.secret, owned(userId)) : null;
}

async function requireToken(userId: string): Promise<string> {
  const token = await tokenOf(userId);
  if (!token) throw new HttpError(400, "Connect your GitHub account first.", "github_needed");
  return token;
}

export interface Repo {
  name: string;
  private: boolean;
  description: string;
}

export async function listRepos(userId: string): Promise<Repo[]> {
  const rows = await ask<any[]>(await requireToken(userId), "/user/repos?sort=pushed&per_page=100");
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    name: String(row.full_name),
    private: row.private === true,
    description: String(row.description ?? "").slice(0, 200),
  }));
}

/** Whether the person's account is needed to read a repository. A public one needs none. */
export async function isPrivate(userId: string, repo: string): Promise<boolean> {
  const token = await tokenOf(userId);
  if (!token) return false;
  const response = await github(token, `/repos/${repo}`);
  return response.ok && ((await response.json()) as { private?: unknown }).private === true;
}

/** The newest commit of a branch, with its code as a tar archive. */
export async function fetchArchive(
  userId: string,
  repo: string,
  branch: string | null,
): Promise<{ sha: string; branch: string; bytes: Uint8Array<ArrayBuffer> }> {
  const token = await requireToken(userId);
  const name = branch ?? (await ask<{ default_branch: string }>(token, `/repos/${repo}`)).default_branch;
  const { sha } = await ask<{ sha: string }>(token, `/repos/${repo}/commits/${encodeURIComponent(name)}`);
  let response = await github(token, `/repos/${repo}/tarball/${sha}`);
  const next = response.headers.get("location");
  if (response.status >= 300 && response.status < 400 && next) {
    // The address carries its own short-lived pass, so the token stays here.
    if (new URL(next).host !== "codeload.github.com") throw new HttpError(502, "GitHub did not send the code.");
    response = await fetch(next, { signal: AbortSignal.timeout(90_000) });
  }
  if (!response.ok || !response.body) throw new HttpError(502, "GitHub did not send the code. Try again.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_ARCHIVE) {
      await reader.cancel().catch(() => {});
      throw new HttpError(
        413,
        "This private repository is over 25 MB compressed, which is too large here.",
        "too_large",
      );
    }
    chunks.push(value);
  }
  return { sha, branch: name, bytes: new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer()) };
}

export interface PushedFile {
  path: string;
  mode: string;
  /** null for a file that was deleted. */
  contents: Uint8Array | null;
}

const toBase64 = (bytes: Uint8Array) => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
};
const asText = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** Commits files onto a branch, making the branch the first time. Returns the commit. */
export async function pushFiles(input: {
  userId: string;
  repo: string;
  branch: string;
  /** The commit the changes were made on. */
  base: string;
  /** What was pushed before, when this adds to it. */
  last: string | null;
  message: string;
  files: PushedFile[];
}): Promise<string> {
  const token = await requireToken(input.userId);
  const at = `/repos/${input.repo}/git`;
  const post = <T>(path: string, body: unknown, method = "POST") => ask<T>(token, path, { method, body });
  const entries: object[] = [];
  for (const { path, mode, contents } of input.files) {
    const entry = { path, mode, type: "blob" };
    const text = contents && asText(contents);
    if (!contents) entries.push({ ...entry, sha: null });
    else if (text !== null) entries.push({ ...entry, content: text });
    else {
      const { sha } = await post<{ sha: string }>(`${at}/blobs`, { content: toBase64(contents), encoding: "base64" });
      entries.push({ ...entry, sha });
    }
  }
  const commit = await ask<{ commit: { tree: { sha: string } } }>(token, `/repos/${input.repo}/commits/${input.base}`);
  const tree = await post<{ sha: string }>(`${at}/trees`, { base_tree: commit.commit.tree.sha, tree: entries });
  const { sha } = await post<{ sha: string }>(`${at}/commits`, {
    message: input.message,
    tree: tree.sha,
    parents: [input.last ?? input.base],
  });
  // Without force, so commits someone else added to the branch are never lost.
  if (input.last)
    await post(
      `${at}/refs/heads/${input.branch.split("/").map(encodeURIComponent).join("/")}`,
      { sha, force: false },
      "PATCH",
    );
  else await post(`${at}/refs`, { ref: `refs/heads/${input.branch}`, sha });
  return sha;
}

export async function openPull(input: {
  userId: string;
  repo: string;
  branch: string;
  into: string;
  title: string;
  body: string;
}): Promise<string> {
  const { html_url } = await ask<{ html_url: unknown }>(
    await requireToken(input.userId),
    `/repos/${input.repo}/pulls`,
    { method: "POST", body: { title: input.title, body: input.body, head: input.branch, base: input.into } },
  );
  const url = String(html_url);
  if (!url.startsWith("https://github.com/")) throw new HttpError(502, "GitHub gave no address for the pull request.");
  return url;
}
