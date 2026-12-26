/**
 * What Lumi may do on GitHub, and for whom.
 *
 * @Lumi and /ask plan actions; this file decides which of them the asker may run and runs them
 * straight away (no confirmation step). The asker's tier comes from their Discord roles and
 * permissions, never from what a message says.
 *
 * - Everyone: open a new issue.
 * - Mentors and admins: also rename, edit descriptions, comment, label, assign, close and reopen
 *   any issue or pull request.
 * Lumi never writes code or opens pull requests. Every action is logged to #mod-log.
 */

import type { Env, Json } from "./env.ts";
import { PROJECTS } from "./data.ts";
import { REPOS } from "./repos.ts";
import { type Sources, fill } from "./sources.ts";
import { member } from "./team.ts";
import { COLOR, UA, UserError, card, clip } from "./ui.ts";

export type Tier = "admin" | "mentor" | "member";

const ADMINISTRATOR = 8n;

export function tier(member: Json | undefined, env: Env): Tier {
  let perms = 0n;
  try {
    perms = BigInt(member?.permissions ?? "0");
  } catch {
    perms = 0n;
  }
  if (perms & ADMINISTRATOR) return "admin";
  const staff = (env.STAFF_ROLE_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if ((member?.roles || []).some((r: string) => staff.includes(r))) return "mentor";
  return "member";
}

const ids = (list?: string) => (list || "").split(",").map((s) => s.trim()).filter(Boolean);

/**
 * The tier from roles alone, for chat messages: the Gateway's message events carry the member's
 * roles but not their permissions, so admins are recognised by ADMIN_ROLE_IDS (Elixpo, Org Admin).
 */
export function tierFromRoles(roles: string[] | undefined, env: Env): Tier {
  const have = roles || [];
  if (have.some((r) => ids(env.ADMIN_ROLE_IDS).includes(r))) return "admin";
  if (have.some((r) => ids(env.STAFF_ROLE_IDS).includes(r))) return "mentor";
  return "member";
}

export const canEdit = (t: Tier) => t === "admin" || t === "mentor";

/** Tools, with the arguments the model must give and a line for the prompt. */
export const TOOLS: Record<string, { staff: boolean; needs: string[]; help: string }> = {
  open_issue: { staff: false, needs: ["repo", "title", "body"], help: 'open_issue {"repo","title","body"}: open a new issue.' },
  set_title: { staff: true, needs: ["repo", "number", "title"], help: 'set_title {"repo","number","title"}: rename an issue or pull request.' },
  edit_description: {
    staff: true, needs: ["repo", "number", "body"],
    help: 'edit_description {"repo","number","body","append"}: append (true, default) adds body to the end; false replaces the whole description, so use it only when they gave the full new text.',
  },
  comment: { staff: true, needs: ["repo", "number", "body"], help: 'comment {"repo","number","body"}: comment on an issue or pull request.' },
  add_labels: { staff: true, needs: ["repo", "number", "labels"], help: 'add_labels {"repo","number","labels":[...]}' },
  remove_labels: { staff: true, needs: ["repo", "number", "labels"], help: 'remove_labels {"repo","number","labels":[...]}' },
  assign: { staff: true, needs: ["repo", "number", "login"], help: 'assign {"repo","number","login"}: assign a GitHub user.' },
  close: { staff: true, needs: ["repo", "number"], help: 'close {"repo","number","reason"}: reason "completed" (default) or "not_planned".' },
  reopen: { staff: true, needs: ["repo", "number"], help: 'reopen {"repo","number"}' },
};

export const toolsFor = (t: Tier) => Object.keys(TOOLS).filter((name) => canEdit(t) || !TOOLS[name].staff);

export interface Action {
  tool: string;
  repo: string;
  number?: number;
  title?: string;
  body?: string;
  labels?: string[];
  login?: string;
  reason?: string;
  append?: boolean;
}

const KNOWN_REPOS = new Set(REPOS.map(([name]) => name));

/** Checks one planned action against the asker's tier. Returns the clean action, or why it was refused. */
export function check(raw: Json, t: Tier): Action | string {
  const tool = String(raw?.tool || "");
  const spec = TOOLS[tool];
  if (!spec) return `I can't do "${clip(tool || "that", 40)}".`;
  if (spec.staff && !canEdit(t)) return "Only mentors and admins can change existing issues and pull requests.";
  const named = String(raw.repo || "").replace(/^elixpo\//, "").trim();
  const repo = PROJECTS[named.toLowerCase()] || named; // "crumb" → "crumb.elixpo"
  if (!KNOWN_REPOS.has(repo)) return `I don't know a public Elixpo repository called "${clip(repo || "?", 40)}".`;
  const action: Action = { tool, repo };
  if (spec.needs.includes("number")) {
    const n = Number(raw.number);
    if (!Number.isInteger(n) || n < 1) return `${tool} needs an issue or pull request number.`;
    action.number = n;
  }
  if (spec.needs.includes("title")) {
    const title = clip(String(raw.title || "").trim(), tool === "open_issue" ? 100 : 256);
    if (!title) return `${tool} needs a title.`;
    action.title = title;
  }
  if (spec.needs.includes("body")) {
    const body = clip(String(raw.body || "").trim(), 60_000); // GitHub allows 65,536
    if (!body) return `${tool} needs some text.`;
    action.body = body;
  }
  if (spec.needs.includes("labels")) {
    const labels = (Array.isArray(raw.labels) ? raw.labels : String(raw.labels || "").split(","))
      .map((l: unknown) => clip(String(l).trim(), 50)).filter(Boolean).slice(0, 10);
    if (!labels.length) return `${tool} needs at least one label.`;
    action.labels = labels;
  }
  if (spec.needs.includes("login")) {
    // The core team maps to GitHub by name, Discord username or mention. Anyone else needs their
    // GitHub username: a Discord mention or display name is never a GitHub login.
    const asked = String(raw.login || "").trim();
    const known = member(asked);
    const login = known?.github || asked.replace(/^@/, "");
    if (!known && (/^<@!?\d+>$|^\d{15,}$/.test(asked) || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(login))) {
      return `I need their GitHub username to assign ${action.repo}#${action.number}. What is it?`;
    }
    action.login = login;
  }
  if (tool === "close") action.reason = raw.reason === "not_planned" ? "not_planned" : "completed";
  if (tool === "edit_description") action.append = raw.append !== false;
  return action;
}

/** One line saying what the action will do. */
export function summary(a: Action): string {
  const ref = `${a.repo}#${a.number}`;
  switch (a.tool) {
    case "open_issue": return `Open an issue in ${a.repo}: “${a.title}”`;
    case "set_title": return `Rename ${ref} to “${a.title}”`;
    case "edit_description": return `${a.append ? "Add to" : "Replace"} the description of ${ref}`;
    case "comment": return `Comment on ${ref}`;
    case "add_labels": return `Add ${a.labels!.map((l) => `\`${l}\``).join(", ")} to ${ref}`;
    case "remove_labels": return `Remove ${a.labels!.map((l) => `\`${l}\``).join(", ")} from ${ref}`;
    case "assign": return `Assign ${ref} to @${a.login}`;
    case "close": return `Close ${ref} (${a.reason === "not_planned" ? "not planned" : "completed"})`;
    case "reopen": return `Reopen ${ref}`;
    default: return a.tool;
  }
}

const TAG = "lumi:";

/** The confirmation card for one action. Its footer carries the action, its description the text. */
export function actionEmbed(a: Action, budget: number): Json {
  const { body, ...rest } = a;
  return {
    title: clip(summary(a), 256),
    url: a.number ? `https://github.com/elixpo/${a.repo}/issues/${a.number}` : undefined,
    description: body ? clip(body, budget) : undefined,
    color: TOOLS[a.tool].staff ? COLOR.warn : COLOR.lumi,
    footer: { text: TAG + JSON.stringify(rest) },
  };
}

/** Reads actions back from a confirmation message Lumi sent (only Lumi can write those embeds). */
export function actionsFrom(message: Json): Json[] {
  return (message?.embeds || [])
    .filter((e: Json) => String(e?.footer?.text || "").startsWith(TAG))
    .map((e: Json) => {
      try {
        return { ...JSON.parse(e.footer.text.slice(TAG.length)), ...(e.description ? { body: e.description } : {}) };
      } catch {
        return {};
      }
    });
}

/** Stops text from Discord pinging people on GitHub ("@name" becomes "@\u200bname"). */
export const neutralise = (text: string) => text.replace(/@(?=[A-Za-z0-9])/g, "@\u200b");

/** Who asked, for attribution lines and the audit log. */
export function asker(interaction: Json): { id: string; name: string } {
  const user = interaction.member?.user || interaction.user || {};
  return { id: String(user.id || "?"), name: String(user.global_name || user.username || "someone") };
}

export async function gh(env: Env, method: string, path: string, body?: unknown): Promise<Json> {
  if (!env.GITHUB_WRITE_TOKEN) throw new UserError("GitHub write access isn't set up yet");
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      authorization: `Bearer ${env.GITHUB_WRITE_TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": UA,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    let detail = "";
    try {
      detail = (await res.json()).message || "";
    } catch {
      detail = "";
    }
    throw new Error(`GitHub answered ${res.status}${detail ? `: ${clip(detail, 120)}` : ""}`);
  }
  return res.status === 204 ? {} : res.json();
}

export interface Result {
  done: string;
  url: string;
  number?: number; // the issue an open_issue made
}

/** Runs one checked action. Members' text is neutralised; staff may @mention on purpose. */
export async function run(env: Env, a: Action, who: string, t: Tier): Promise<Result> {
  const org = env.GITHUB_ORG;
  if (a.tool === "open_issue") {
    const text = canEdit(t) ? a.body! : neutralise(a.body!);
    const footer = `\n\n---\n<sub>Opened from the Elixpo Discord by **${neutralise(who)}** through Lumi.</sub>`;
    const issue = await gh(env, "POST", `/repos/${org}/${a.repo}/issues`, { title: canEdit(t) ? a.title : neutralise(a.title!), body: text + footer });
    return { done: `Opened ${a.repo}#${issue.number}: ${a.title}`, url: issue.html_url, number: Number(issue.number) };
  }
  const base = `/repos/${org}/${a.repo}/issues/${a.number}`;
  const url = `https://github.com/${org}/${a.repo}/issues/${a.number}`;
  const ref = `${a.repo}#${a.number}`;
  switch (a.tool) {
    case "set_title":
      await gh(env, "PATCH", base, { title: a.title });
      return { done: `Renamed ${ref} to “${a.title}”`, url };
    case "edit_description": {
      let body = a.body!;
      if (a.append) {
        const current = String((await gh(env, "GET", base)).body || "").trimEnd();
        body = current ? `${current}\n\n${body}` : body;
      }
      await gh(env, "PATCH", base, { body });
      return { done: `${a.append ? "Added to" : "Replaced"} the description of ${ref}`, url };
    }
    case "comment": {
      const c = await gh(env, "POST", `${base}/comments`, { body: `${a.body}\n\n<sub>From ${neutralise(who)}, through Lumi on Discord</sub>` });
      return { done: `Commented on ${ref}`, url: c.html_url || url };
    }
    case "add_labels": {
      // GitHub quietly creates a label that doesn't exist, so a typo would make a new one: match existing labels only.
      const existing: Json[] = await gh(env, "GET", `/repos/${org}/${a.repo}/labels?per_page=100`);
      const byName = new Map(existing.map((l) => [String(l.name).toLowerCase(), String(l.name)]));
      const missing = a.labels!.filter((l) => !byName.has(l.toLowerCase()));
      if (missing.length) {
        const some = existing.slice(0, 15).map((l) => l.name).join(", ");
        throw new Error(`${a.repo} has no label ${missing.map((l) => `"${l}"`).join(", ")}. Labels there: ${some}`);
      }
      const labels = a.labels!.map((l) => byName.get(l.toLowerCase())!);
      await gh(env, "POST", `${base}/labels`, { labels });
      return { done: `Added ${labels.join(", ")} to ${ref}`, url };
    }
    case "remove_labels":
      for (const l of a.labels!) await gh(env, "DELETE", `${base}/labels/${encodeURIComponent(l)}`);
      return { done: `Removed ${a.labels!.join(", ")} from ${ref}`, url };
    case "assign": {
      try {
        await gh(env, "GET", `/users/${a.login}`);
      } catch {
        throw new Error(`There's no GitHub user called ${a.login}. What's their GitHub username?`);
      }
      // GitHub answers 201 even when it skips an assignee it won't accept, so check who is actually assigned.
      const after = await gh(env, "POST", `${base}/assignees`, { assignees: [a.login] });
      const assigned = (after.assignees || []).some((u: Json) => String(u.login).toLowerCase() === a.login!.toLowerCase());
      if (!assigned) throw new Error(`GitHub didn't let me assign ${a.login} to ${ref}: they need to be in the Elixpo organisation or to have commented on it first.`);
      return { done: `Assigned ${ref} to ${a.login}`, url };
    }
    case "close":
      await gh(env, "PATCH", base, { state: "closed", state_reason: a.reason });
      return { done: `Closed ${ref}`, url };
    case "reopen":
      await gh(env, "PATCH", base, { state: "open" });
      return { done: `Reopened ${ref}`, url };
    default:
      throw new Error(`unknown action ${a.tool}`);
  }
}

/**
 * Checks and runs planned actions straight away, logs each change to #mod-log, and returns one line
 * per action for Lumi's reply: ✅ done (with link), ❓ something she needs to ask, ⛔ not allowed, ⚠️ failed.
 */
export async function applyActions(env: Env, raws: Json[], t: Tier, who: { id: string; name: string }, sources: Sources = {}): Promise<string[]> {
  const lines: string[] = [];
  let opened: { repo: string; number: number } | undefined;
  for (const planned of raws.slice(0, 5)) {
    // Labels like {{m2}} or {{file:skill.md}} become the exact text; "number": "new" is the issue just opened.
    const raw: Json = { ...planned };
    for (const field of ["title", "body"]) if (typeof raw[field] === "string") raw[field] = fill(raw[field], sources);
    if (opened && planned.tool !== "open_issue" && (raw.number === "new" || raw.number === undefined || raw.number === null)) {
      raw.number = opened.number;
      raw.repo = raw.repo || opened.repo;
    }
    const a = check(raw, t);
    if (typeof a === "string") {
      lines.push(`${a.endsWith("?") ? "❓" : "⛔"} ${a}`);
      continue;
    }
    try {
      const r = await run(env, a, who.name, t);
      if (a.tool === "open_issue" && r.number) opened = { repo: a.repo, number: r.number };
      lines.push(`✅ [${r.done}](<${r.url}>)`);
      await audit(env, who, t, r.done, r.url);
    } catch (err) {
      const msg = (err as Error).message;
      lines.push(`${msg.endsWith("?") ? "❓" : "⚠️"} ${msg}`);
    }
  }
  return lines;
}

export const MOD_LOG = "1582129263572820031"; // #mod-log

/** One line in #mod-log, posted by Lumi herself. Never fails the action; the token is never logged. */
export async function audit(env: Env, who: { id: string; name: string }, t: Tier, done: string, url: string): Promise<void> {
  if (!env.DISCORD_BOT_TOKEN) return;
  try {
    await fetch(`https://discord.com/api/v10/channels/${MOD_LOG}/messages`, {
      method: "POST",
      headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json", "user-agent": UA },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [card({
          title: clip(done, 256), url, color: COLOR.info,
          description: `Asked by <@${who.id}> (${who.name}, ${t}).`,
          footer: "Lumi audit log",
        })],
      }),
    });
  } catch {
    // the audit line is best effort
  }
}
