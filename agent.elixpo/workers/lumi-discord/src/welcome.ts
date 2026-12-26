/**
 * The welcome comment on a new pull request, posted the moment it opens.
 *
 * An organisation webhook (pull_request events) calls POST /github on this Worker. The Worker checks
 * GitHub's signature, then posts the same comment as agents/elixpoo_v2/welcome.py, as elixpoo, with
 * the same hidden marker. The scheduled sweep in Actions stays as a backup and skips pull requests
 * that already have it. No pull request code runs anywhere, so fork pull requests are safe.
 *
 * Keep welcomeBody() word for word in step with welcome.py: test/fixtures/pr-welcome.md is rendered
 * by the Python version and both test suites compare against it.
 */

import type { Env, Json } from "./env.ts";
import { UA } from "./ui.ts";

const DISCORD_INVITE = "https://discord.gg/PpUYZy65G8";
const DISCLOSURE = "_Posted by elixpoo, Elixpo's automated project-management agent._";
const SELF = "elixpoo";

export function welcomeMarker(repository: string, number: number): string {
  const safe = `pr-welcome:${repository.toLowerCase()}-${number}`.replace(/[^a-z0-9_.:-]/g, "-");
  return `<!-- elixpoo:v2:${safe} -->`;
}

export function welcomeBody(repository: string, author: string, number: number): string {
  const text = [
    `👋 Thanks for opening this pull request, @${author}!`,
    "",
    `- **Talk to us on Discord.** Join [#review-requests](${DISCORD_INVITE}) and post this PR's link ` +
      "with one line on what it does and the issue it closes. That is the fastest way to reach a " +
      "mentor, ask a question or check on a review.",
    `- **Star [${repository}](https://github.com/elixpo/${repository})** ⭐ if you haven't yet. ` +
      "It helps other people find the project.",
    "- **Show your work in one place.** [me.elixpo.com](https://me.elixpo.com) gives you a " +
      "portfolio page that brings together your work across projects.",
    "",
    "Code review itself happens here on GitHub.",
  ].join("\n");
  return `${text.trim()}\n\n${DISCLOSURE}\n\n${welcomeMarker(repository, number)}`;
}

/** GitHub's X-Hub-Signature-256: HMAC-SHA256 of the raw body with the webhook secret. */
export async function validSignature(secret: string, body: string, header: string | null): Promise<boolean> {
  if (!secret || !header?.startsWith("sha256=")) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const expected = "sha256=" + [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (expected.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

const gh = (env: Env, method: string, path: string, body?: unknown) =>
  fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GITHUB_WRITE_TOKEN}`,
      "user-agent": UA,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });

/** Handles one webhook delivery. Answers fast; GitHub only needs a 2xx. */
export async function onGitHub(request: Request, env: Env): Promise<Response> {
  const body = await request.text();
  if (!(await validSignature(env.GITHUB_WEBHOOK_SECRET || "", body, request.headers.get("x-hub-signature-256")))) {
    return new Response("Bad signature", { status: 401 });
  }
  const event = request.headers.get("x-github-event");
  if (event === "ping") return new Response("pong");
  if (event !== "pull_request") return new Response("ignored");
  const p = JSON.parse(body) as Json;
  const pr = p.pull_request || {};
  const repo = String(p.repository?.name || "");
  const author = String(pr.user?.login || "");
  if (p.action !== "opened" || p.repository?.private || p.repository?.owner?.login?.toLowerCase() !== "elixpo") return new Response("ignored");
  if (!repo || !author || author.toLowerCase() === SELF) return new Response("ignored");
  if (!env.GITHUB_WRITE_TOKEN) return new Response("no token", { status: 503 });
  const number = Number(pr.number);
  const comments = await gh(env, "GET", `/repos/elixpo/${repo}/issues/${number}/comments?per_page=100`);
  const marker = welcomeMarker(repo, number);
  if (comments.ok && ((await comments.json()) as Json[]).some((c) => String(c.body || "").includes(marker))) {
    return new Response("already welcomed");
  }
  const posted = await gh(env, "POST", `/repos/elixpo/${repo}/issues/${number}/comments`, { body: welcomeBody(repo, author, number) });
  console.log(JSON.stringify({ lumi: "pr-welcome", pull: `${repo}#${number}`, status: posted.status }));
  return new Response(posted.ok ? "welcomed" : `GitHub answered ${posted.status}`, { status: posted.ok ? 200 : 502 });
}
