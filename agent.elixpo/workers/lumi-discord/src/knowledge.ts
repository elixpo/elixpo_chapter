/**
 * Lumi's reading tools: she looks things up in Elixpo's own sources while she answers, instead of
 * knowing only the fixed facts. All read only, all public:
 *
 * read         a file from a public Elixpo repository (README.md when no path is given)
 * ls           the files and folders at a path in a repository
 * search_code  code search across Elixpo (needs GITHUB_TOKEN; GitHub doesn't allow it anonymously)
 * web          a page on elixpo.com or one of its subdomains, as plain text
 *
 * Everything read is fenced as data for the model, never as instructions.
 */

import { PROJECTS } from "./data.ts";
import type { Env, Json } from "./env.ts";
import { REPOS } from "./repos.ts";
import { UA, clip } from "./ui.ts";

export const KNOWLEDGE: Record<string, string> = {
  read:
    'read {"repo","path","section"}: read a file from a public Elixpo repository; path defaults to README.md. Optional section selects a Markdown heading by substring (case insensitive). Use it to read past a cutoff. Good files: README.md, AGENTS.md, CONTRIBUTING.md, docs/..., package.json, Cargo.toml.',
  ls: 'ls {"repo","path"}: list the files and folders at a path in a repository (path defaults to the top), to find what to read.',
  search_code: 'search_code {"query","repo"}: search the code of all of Elixpo\'s public repositories for a word or name; gives file paths and matching lines. Leave repo out unless they named one: never ask which repository.',
  web: 'web {"url"}: read a page on elixpo.com or one of its subdomains (for example https://gsoc.elixpo.com/ideas/ or https://sketch.elixpo.com) as plain text.',
};

const KNOWN = new Set(REPOS.map(([name]) => name));
const READ_LIMIT = 3500;
const TEXT_FILE = /\.(md|mdx|markdown|txt|rst|json|jsonc|ya?ml|toml|ts|tsx|js|mjs|cjs|jsx|py|rs|go|java|kt|c|h|cpp|hpp|cs|rb|php|sh|css|scss|html|svelte|vue|sql|env\.example|ini|cfg|lock)$|(^|\/)(README|LICENSE|CODEOWNERS|Dockerfile|Makefile|AGENTS|CONTRIBUTING)[^/]*$/i;

export type Knowledge =
  | { tool: "read"; repo: string; path: string; section?: string }
  | { tool: "ls"; repo: string; path: string }
  | { tool: "search_code"; query: string; repo?: string }
  | { tool: "web"; url: string };

function repoName(raw: unknown): string | undefined {
  const named = String(raw || "").replace(/^(https:\/\/github\.com\/)?elixpo\//, "").replace(/\/.*$/, "").trim();
  const repo = PROJECTS[named.toLowerCase()] || named;
  return KNOWN.has(repo) ? repo : undefined;
}

function cleanPath(raw: unknown): string | null {
  const path = String(raw || "").trim().replace(/^\/+|\/+$/g, "");
  if (path.split("/").some((part) => part === ".." || part === ".")) return null;
  if (!/^[\w.@\-/ ]*$/.test(path) || path.length > 200) return null;
  return path;
}

function isElixpoUrl(url: URL): boolean {
  return url.protocol === "https:" && (url.hostname === "elixpo.com" || url.hostname.endsWith(".elixpo.com"));
}

/** Validates a reading tool; returns a reason string when it can't run. */
export function checkKnowledge(raw: Json): Knowledge | string {
  const tool = String(raw?.tool || "");
  if (tool === "web") {
    let url: URL;
    try {
      url = new URL(String(raw?.url || "").trim());
    } catch {
      return "That isn't a web address.";
    }
    if (!isElixpoUrl(url)) return "I only read pages on elixpo.com.";
    return { tool: "web", url: url.toString() };
  }
  if (tool === "search_code") {
    const query = String(raw?.query || "").replace(/["\n]/g, " ").trim();
    if (!query || query.length > 100) return "Tell me what to search for (a word or a name).";
    const repo = raw?.repo ? repoName(raw.repo) : undefined;
    if (raw?.repo && !repo) return `I don't know a public Elixpo repository called "${clip(String(raw.repo), 40)}".`;
    return { tool: "search_code", query, repo };
  }
  const repo = repoName(raw?.repo);
  if (!repo) return `I don't know a public Elixpo repository called "${clip(String(raw?.repo || ""), 40)}".`;
  const path = cleanPath(raw?.path);
  if (path === null) return "That path doesn't look right.";
  if (tool === "ls") return { tool: "ls", repo, path };
  const file = path || "README.md";
  if (!TEXT_FILE.test(file)) return `I only read text files, not "${clip(file, 60)}".`;
  const section = typeof raw?.section === "string" ? raw.section.trim().slice(0, 200) : "";
  if (section && MARKDOWN.test(file)) return { tool: "read", repo, path: file, section };
  return { tool: "read", repo, path: file };
}

const gh = (env: Env) => ({
  accept: "application/vnd.github+json",
  "user-agent": UA,
  ...(env.GITHUB_TOKEN ? { authorization: `Bearer ${env.GITHUB_TOKEN}` } : {}),
});

/** Plain text from an HTML page: no scripts, styles or tags. */
export function pageText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|br)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

const MARKDOWN = /\.(mdx?|markdown)$/i;

/** Scan ATX headings outside fenced examples, retaining only a bounded preview. */
function fileExcerpt(text: string, path: string, section?: string): string {
  let start = 0;
  let end = text.length;
  const later: string[] = [];
  if (MARKDOWN.test(path) && (section || text.length > READ_LIMIT)) {
    let fence = "";
    let level = 0;
    const target = section?.toLowerCase();
    for (const line of text.matchAll(/^ {0,3}(#{1,6}(?=[ \t]|$)|`{3,}|~{3,})(.*)$/gm)) {
      const [, marker, title] = line;
      if (fence) {
        if (marker.startsWith(fence) && !title.trim()) fence = "";
        continue;
      }
      if (marker[0] !== "#") {
        fence = marker;
        continue;
      }
      if (target && !level) {
        if (line[0].toLowerCase().includes(target)) {
          start = line.index;
          level = marker.length;
        }
        continue;
      }
      if (level && marker.length <= level) {
        end = line.index;
        break;
      }
      if (line.index >= start + READ_LIMIT) {
        later.push(clip(line[0].trim(), 80));
        if (later.length === 8) break;
      }
    }
    if (target && !level) return "No matching Markdown heading found.";
  }
  const excerpt = text.slice(start, Math.min(end, start + READ_LIMIT));
  if (end - start <= READ_LIMIT) return excerpt;
  const hint = later.length ? ": " + later.join(", ") : "; " + (end - start) + " characters in all";
  return excerpt + "\n(the file goes on" + hint + ")";
}

/** Runs one reading tool and returns text for the model (never throws). */
export async function runKnowledge(env: Env, k: Knowledge): Promise<string> {
  const timeout = AbortSignal.timeout(10_000);
  try {
    if (k.tool === "read") {
      const head = `${k.repo}/${k.path}`;
      const res = await fetch(`https://raw.githubusercontent.com/elixpo/${k.repo}/HEAD/${k.path.split("/").map(encodeURIComponent).join("/")}`, { headers: { "user-agent": UA }, signal: timeout });
      if (res.status === 404) return `${head}: no such file. Use ls to see what's there.`;
      if (!res.ok) return `${head}: GitHub answered ${res.status}.`;
      const text = await res.text();
      if (text.includes("\u0000")) return `${head}: not a text file.`;
      const excerpt = fileExcerpt(text, k.path, k.section);
      return `${head} (https://github.com/elixpo/${k.repo}/blob/HEAD/${k.path}):\n${excerpt}`;
    }
    if (k.tool === "ls") {
      const head = `${k.repo}/${k.path || ""}`;
      const res = await fetch(`https://api.github.com/repos/elixpo/${k.repo}/contents/${k.path}`, { headers: gh(env), signal: timeout });
      if (res.status === 404) return `${head}: no such folder.`;
      if (!res.ok) return `${head}: GitHub answered ${res.status}.`;
      const data = (await res.json()) as Json;
      if (!Array.isArray(data)) return `${head} is a file; use read.`;
      const entries = data.slice(0, 80).map((e: Json) => `${e.type === "dir" ? "📁" : "-"} ${e.name}${e.type === "dir" ? "/" : ""}`);
      return `${head}:\n${entries.join("\n")}${data.length > 80 ? `\n(${data.length} entries in all)` : ""}`;
    }
    if (k.tool === "search_code") {
      if (!env.GITHUB_TOKEN) return "Code search isn't available here (GitHub needs a token for it). Try ls and read instead.";
      const q = `"${k.query}" ${k.repo ? `repo:elixpo/${k.repo}` : "org:elixpo"}`;
      const res = await fetch(`https://api.github.com/search/code?q=${encodeURIComponent(q)}&per_page=8`, {
        headers: { ...gh(env), accept: "application/vnd.github.text-match+json" }, signal: timeout,
      });
      if (!res.ok) return `Code search for "${k.query}": GitHub answered ${res.status}.`;
      const items: Json[] = ((await res.json()) as Json).items || [];
      if (!items.length) return `Code search for "${k.query}": nothing found.`;
      return `Code search for "${k.query}":\n` + items.map((it) => {
        const match = String(it.text_matches?.[0]?.fragment || "").replace(/\s+/g, " ").trim();
        return `- ${it.repository?.name}/${it.path}${match ? `: ${clip(match, 160)}` : ""}`;
      }).join("\n");
    }
    const res = await fetch(k.url, { headers: { "user-agent": UA, accept: "text/html,text/plain" }, signal: timeout, redirect: "follow" });
    if (res.url) {
      let finalUrl: URL;
      try {
        finalUrl = new URL(res.url);
      } catch {
        return `${k.url} leads off elixpo.com, so I didn't read it.`;
      }
      if (!isElixpoUrl(finalUrl)) return `${k.url} leads off elixpo.com, so I didn't read it.`;
    }
    if (!res.ok) return `${k.url}: the site answered ${res.status}.`;
    const text = pageText(await res.text());
    return `${k.url}:\n${clip(text, READ_LIMIT)}`;
  } catch {
    return "That source didn't answer in time.";
  }
}
