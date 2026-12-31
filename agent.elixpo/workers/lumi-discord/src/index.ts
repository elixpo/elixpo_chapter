/**
 * Lumi: Elixpo's Discord bot, as an HTTP interactions endpoint on Cloudflare Workers.
 *
 * Discord POSTs every slash command, message command, button press and form here; Lumi verifies
 * the Ed25519 signature and answers. Nothing stays running, so it costs nothing while idle.
 *
 * - Reads: /status, /warmups, /changelog, /ideas, /links, /help (public data only).
 * - /ask is the one place to ask for anything: Lumi answers from a fixed Elixpo context and, in the
 *   same model call, plans the GitHub actions the person asked for. Which actions are allowed depends
 *   on their Discord role: anyone can open an issue; mentors and admins can also edit issues and pull
 *   requests. Changes run straight away (no confirmation step), and every one goes to #mod-log.
 * - "Ask Lumi" on a message explains it, privately.
 * Feeds (#status, #pr-updates, #announcements) are posted separately, also as Lumi with her bot token.
 */

import { aboutReply, plan } from "./ai.ts";
import { readThread } from "./sources.ts";
import { onGitHub } from "./welcome.ts";
import { DIGEST_CRON, digestAction, runDigests } from "./digest.ts";
import { runPlanned } from "./post.ts";
import { THREAD_FOR, THREAD_TYPES, answerCard, bot, confirmMessage, threadHistory } from "./discord.ts";
import { IDEAS, IDEA_FACTS, LOOK, PROJECTS } from "./data.ts";
import type { Env, Json } from "./env.ts";
import { type Tier, actionsFrom, asker, audit, canEdit, check, run, tier } from "./github.ts";
import { COLOR, ELIXPO_ICON, EPHEMERAL, NO_PINGS, UA, UserError, ago, buttons, card, clip, errorReply, hideLinkPreviews, notice } from "./ui.ts";

export { IDEAS, IDEA_FACTS, LOOK, PROJECTS } from "./data.ts";
export { ago, buttons, card } from "./ui.ts";
export { answerCard, confirmMessage, threadHistory } from "./discord.ts";
export { LumiGateway } from "./gateway.ts";
export { LumiDigest } from "./digest.ts";
export type { Env } from "./env.ts";

const HEALTH: Record<string, [string, string]> = {
  operational: ["🟢", "Operational"],
  degraded: ["🟡", "Degraded"],
  outage: ["🔴", "Down"],
  idle: ["⚪", "No traffic"],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export async function verify(request: Request, body: string, publicKey: string): Promise<boolean> {
  const signature = request.headers.get("x-signature-ed25519");
  const timestamp = request.headers.get("x-signature-timestamp");
  if (!signature || !timestamp || !publicKey) return false;
  try {
    const key = await crypto.subtle.importKey("raw", hexToBytes(publicKey), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, hexToBytes(signature), new TextEncoder().encode(timestamp + body));
  } catch {
    return false;
  }
}

async function getJson(url: string, env: Env, github = false): Promise<any> {
  const headers: Record<string, string> = { "user-agent": UA, accept: "application/json" };
  if (github) {
    headers.accept = "application/vnd.github+json";
    if (env.GITHUB_TOKEN) headers.authorization = `Bearer ${env.GITHUB_TOKEN}`;
  }
  const res = await fetch(url, { headers, cf: { cacheTtl: 60 } } as RequestInit);
  if (!res.ok) throw new Error(`${new URL(url).host} answered ${res.status}`);
  return res.json();
}

/** An option of a slash command, or of its subcommand. */
function option(data: Json, name: string): any {
  const opts: Json[] = data.options || [];
  const sub = opts.find((o) => o.type === 1);
  return (sub ? sub.options || [] : opts).find((o: Json) => o.name === name)?.value;
}

// ── Read-only replies ─────────────────────────────────────────────────────────

export async function statusReply(env: Env): Promise<Json> {
  const data = await getJson(env.STATUS_FEED, env);
  const products: Json[] = data.products || [];
  const by = (h: string) => products.filter((p) => p.health === h);
  const down = by("outage").length, degraded = by("degraded").length;
  const color = down ? COLOR.down : degraded ? COLOR.warn : COLOR.ok;
  const headline = down
    ? `🔴 **${down} service${down > 1 ? "s are" : " is"} down.**`
    : degraded
      ? `🟡 **${degraded} service${degraded > 1 ? "s are" : " is"} degraded.**`
      : "🟢 **All monitored services are operational.**";
  const fields = (["outage", "degraded", "operational", "idle"] as const)
    .filter((h) => by(h).length)
    .map((h) => ({
      name: `${HEALTH[h][0]} ${HEALTH[h][1]} (${by(h).length})`,
      value: clip(by(h).map((p) => `\`${Number(p.uptime24hPct ?? 0).toFixed(1).padStart(5)}%\` ${p.label}`).join("\n"), 1024),
      inline: false,
    }));
  return {
    embeds: [card({
      title: "Elixpo service status", url: "https://status.elixpo.com", color,
      description: `${headline}\nUptime over the last 24 hours, from status.elixpo.com.`,
      thumbnail: LOOK.status.icon, fields, footer: `${products.length} services monitored`,
    })],
    components: buttons(["Open the status page", "https://status.elixpo.com", "📡"]),
  };
}

export async function warmupsReply(env: Env, project?: string): Promise<Json> {
  const look = project ? LOOK[project] : undefined;
  const scope = project && PROJECTS[project] ? `repo:${env.GITHUB_ORG}/${PROJECTS[project]}` : `org:${env.GITHUB_ORG}`;
  const query = `${scope} is:issue is:open label:warm-up no:assignee`;
  const data = await getJson(`https://api.github.com/search/issues?q=${encodeURIComponent(query)}&per_page=8&sort=created`, env, true);
  const items: Json[] = data.items || [];
  const search = `https://github.com/search?q=${encodeURIComponent(query)}&type=issues`;
  const fields = items.map((i) => ({
    name: clip(`${i.repository_url.split("/").pop()} #${i.number}`, 256),
    value: clip(`[${i.title}](${i.html_url})\nopened ${ago(i.created_at)} · 💬 ${i.comments}`, 1024),
  }));
  return {
    embeds: [card({
      title: `🧩 Open warm-up issues${look ? ` · ${look.name}` : ""}`, url: search, color: look?.color ?? COLOR.brand,
      thumbnail: look?.icon,
      description: items.length
        ? `**${data.total_count}** open and unassigned${data.total_count > items.length ? `; the ${items.length} newest are below` : ""}.\nComment on the issue before you start, so two people don't take the same one.`
        : "No open, unassigned warm-ups right now. Ask in #warm-up-help and a mentor will point you to one.",
      fields, footer: "From GitHub · label: warm-up, no assignee",
    })],
    components: buttons(["See them all on GitHub", search, "🔎"], ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`, "🧭"]),
  };
}

export async function changelogReply(env: Env, project: string): Promise<Json> {
  const repo = PROJECTS[project];
  const look = LOOK[project];
  if (!repo) return { embeds: [card({ title: "Unknown project", color: COLOR.down, description: "Pick one from the list." })] };
  const pulls: Json[] = await getJson(
    `https://api.github.com/repos/${env.GITHUB_ORG}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=30`,
    env,
    true,
  );
  const merged = pulls.filter((p) => p.merged_at).sort((a, b) => b.merged_at.localeCompare(a.merged_at)).slice(0, 8);
  const fields = merged.map((p) => ({
    name: clip(`#${p.number}`, 256),
    value: clip(`[${p.title}](${p.html_url})\nby @${p.user?.login} · merged ${ago(p.merged_at)}`, 1024),
  }));
  const repoUrl = `https://github.com/${env.GITHUB_ORG}/${repo}`;
  return {
    embeds: [card({
      title: `${look?.emoji ?? "🔀"} What's new in ${look?.name ?? repo}`, url: `${repoUrl}/pulls?q=is%3Apr+is%3Amerged`,
      color: look?.color, thumbnail: look?.icon,
      description: merged.length ? `The ${merged.length} most recently merged pull requests in **${repo}**.` : "Nothing merged recently.",
      fields, footer: `From GitHub · ${repo}`,
    })],
    components: buttons(["All merged PRs", `${repoUrl}/pulls?q=is%3Apr+is%3Amerged`, "🔀"], ["Repository", repoUrl, "📦"]),
  };
}

export function ideasReply(env: Env): Json {
  const order = ["Crumb", "LixBlogs", "LixSketch", "Falera"];
  const emoji: Record<string, string> = { Crumb: "🦀", LixBlogs: "✍️", LixSketch: "🎨", Falera: "🐼" };
  const fields = order.map((project) => ({
    name: `${emoji[project]} ${project}`,
    value: IDEAS.filter(([, , p]) => p === project).map(([slug, title]) => {
      const [hours, level, mentors] = IDEA_FACTS[slug] || [0, "", ""];
      return `[${title}](${env.GSOC_SITE}/ideas/${slug}/)\n\`${hours} h\` · ${level} · ${mentors}`;
    }).join("\n\n"),
  }));
  return {
    embeds: [card({
      title: "🌱 GSoC 2027 project ideas", url: `${env.GSOC_SITE}/ideas/`,
      thumbnail: "https://gsoc.elixpo.com/icon-512.png",
      description: "Elixpo is applying to be a mentoring organisation for Google Summer of Code 2027. Each idea has two mentors (primary / backup).",
      fields, footer: `${IDEAS.length} ideas · gsoc.elixpo.com`,
    })],
    components: buttons(
      ["All ideas", `${env.GSOC_SITE}/ideas/`, "💡"],
      ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`, "🧭"],
      ["Proposal guide", `${env.GSOC_SITE}/proposal/`, "📝"],
    ),
  };
}

export function linksReply(env: Env): Json {
  return {
    embeds: [card({
      title: "🔗 Elixpo links",
      description: "Everything in one place. Questions and decisions live on GitHub; this server is for quick help.",
      thumbnail: ELIXPO_ICON,
    })],
    components: buttons(
      ["Elixpo", "https://elixpo.com", "🏠"],
      ["GitHub", `https://github.com/${env.GITHUB_ORG}`, "🐙"],
      ["Discussions", `https://github.com/orgs/${env.GITHUB_ORG}/discussions`, "💬"],
      ["Status", "https://status.elixpo.com", "📡"],
      ["GSoC 2027", env.GSOC_SITE, "🌱"],
      ["Contributor guide", `${env.GSOC_SITE}/contributor-guide/`, "🧭"],
      ["Code of Conduct", `${env.GSOC_SITE}/code-of-conduct/`, "📜"],
    ),
  };
}

export function helpReply(staff = false): Json {
  const groups: [string, string[]][] = [
    ["💬 Ask me anything, or ask me to do it", [
      "`/ask` with everything in one go. For example:",
      "• *how do I start contributing to Crumb?*",
      "• *the LixSketch export button crashes on Firefox when the canvas is empty, please open an issue*",
      staff
        ? "• *rename crumb.elixpo#12 to \"Sandbox: deny network by default\", label it security and assign octocat*"
        : "• Changing existing issues and pull requests is for mentors and admins.",
      "I make the change straight away and show you what happened. Every change is logged in #mod-log. Add `private: True` to keep the answer to yourself.",
      "Or just **@Lumi** in any channel, or reply to one of my messages: I answer in a thread and follow the conversation.",
      "Right-click a message → **Apps → Ask Lumi** to get it explained.",
    ]],
    ["🔎 Look things up", [
      "`/status` health of every Elixpo service · `/changelog <project>` latest merges",
      "`/warmups [project]` open, unassigned warm-up issues · `/ideas` GSoC 2027 ideas · `/links` · `/help` this guide",
      "**@Lumi send me a morning digest**: your PRs, reviews and assignments every day in your own thread",
    ]],
  ];
  if (staff) groups.push(["🛡️ Mentors and admins", ["Every change I make for you is logged in #mod-log."]]);
  return {
    embeds: [card({
      title: "👋 Hi, I'm Lumi",
      description: "Elixpo's panda on Discord. I answer questions and take care of GitHub chores for you.",
      color: COLOR.lumi,
      thumbnail: ELIXPO_ICON,
      fields: groups.map(([name, lines]) => ({ name, value: lines.join("\n") })),
      footer: "Only you can see this",
    })],
    flags: EPHEMERAL,
  };
}

// ── /ask ─────────────────────────────────────────────────────────────────────

async function deleteOriginal(appId: string, token: string): Promise<void> {
  try {
    await fetch(`${hook(appId, token)}/messages/@original`, { method: "DELETE", headers: { "user-agent": UA } });
  } catch {
    // the "thinking" placeholder stays; harmless
  }
}

/**
 * Plans, then answers.
 * - A public /ask in a text channel opens a thread named after the question and answers there; the
 *   "thinking" placeholder is removed, so the channel shows only the new thread.
 * - Inside a thread, Lumi reads the recent conversation first and answers in place.
 * - Private asks, or a Worker without DISCORD_BOT_TOKEN, answer in place.
 */
async function ask(env: Env, interaction: Json, question: string, t: Tier, privately: boolean): Promise<void> {
  const appId = interaction.application_id, token = interaction.token;
  const channel = interaction.channel || {};
  const who = asker(interaction);
  let thread = "";
  try {
    const inThread = THREAD_TYPES.includes(channel.type);
    const here = String(channel.id || interaction.channel_id || "");
    const convo = inThread
      ? await readThread(env, here, appId, "", { parent: String(channel.parent_id || "") })
      : await readThread(env, here, appId, "", { limit: 10 });
    const p = await plan(env, question, t, convo.history, who.id);
    // GitHub changes run straight away (no confirmation); the results go under her reply.
    const done = p.actions.length ? await runPlanned(env, p.actions, t, who, String(interaction.guild_id || ""), { ...convo.sources, this: question }) : [];
    const outcome = p.digest ? await digestAction(env, p.digest.do, who, channel.id ? channel : { id: interaction.channel_id }, p.digest.github) : "";
    const answer = answerCard([p.reply, outcome, ...done].filter(Boolean).join("\n"), []);
    const threadType = THREAD_FOR[channel.type];
    if (!privately && env.DISCORD_BOT_TOKEN && interaction.guild_id && threadType) {
      try {
        const made = await bot(env, "POST", `/channels/${channel.id}/threads`, {
          name: clip(`💬 ${question.replace(/\s+/g, " ")}`, 100), type: threadType, auto_archive_duration: 1440,
        });
        thread = String(made.id);
        await bot(env, "PUT", `/channels/${thread}/thread-members/${who.id}`).catch(() => undefined); // so it shows up for them
        await bot(env, "POST", `/channels/${thread}/messages`, answer);
        await deleteOriginal(appId, token);
      } catch {
        thread = "";
        await patchOriginal(appId, token, answer); // no thread after all: answer in place
      }
    } else {
      await patchOriginal(appId, token, answer);
    }
  } catch (err) {
    console.error("ask failed:", err);
    await patchOriginal(appId, token, errorReply(err));
    return;
  }
}

/** Runs confirmed actions one by one, re-checking each against the presser's role. */
async function confirm(env: Env, appId: string, token: string, raws: Json[], t: Tier, who: { id: string; name: string }, thread = ""): Promise<void> {
  const lines: string[] = [];
  const done: { text: string; url: string }[] = [];
  for (const raw of raws) {
    const a = check(raw, t);
    if (typeof a === "string") {
      lines.push(`⛔ ${a}`);
      continue;
    }
    try {
      const r = await run(env, a, who.name, t);
      lines.push(`✅ [${r.done}](${r.url})`);
      done.push({ text: r.done, url: r.url });
      await audit(env, who, t, r.done, r.url);
    } catch (err) {
      console.error("confirm action failed:", err);
      lines.push(`⚠️ ${err instanceof UserError ? err.message : "couldn't finish that on GitHub right now"}`);
    }
  }
  const ok = done.length === raws.length;
  await patchOriginal(appId, token, {
    content: "",
    embeds: [card({ title: ok ? "Done" : done.length ? "Partly done" : "Nothing changed", description: hideLinkPreviews(lines.join("\n")), color: ok ? COLOR.ok : COLOR.warn })],
    components: [],
  });
  if (done.length) {
    const result = { content: `🐼 For <@${who.id}>: ${done.map((d) => `[${clip(d.text, 120)}](<${d.url}>)`).join(" · ")}`, allowed_mentions: NO_PINGS };
    if (thread && env.DISCORD_BOT_TOKEN) {
      try {
        await bot(env, "POST", `/channels/${thread}/messages`, result);
        return;
      } catch {
        // the thread is gone: fall back to the channel
      }
    }
    await postFollowUp(appId, token, result);
  }
}

// ── Discord plumbing ───────────────────────────────────────────────────────────

const hook = (appId: string, token: string) => `https://discord.com/api/v10/webhooks/${appId}/${token}`;

async function patchOriginal(appId: string, token: string, body: Json): Promise<Json> {
  const res = await fetch(`${hook(appId, token)}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ allowed_mentions: NO_PINGS, ...body }),
  });
  if (!res.ok) throw new Error(`Discord answered ${res.status}`);
  return res.status === 204 ? {} : res.json();
}

async function followUp(appId: string, token: string, make: () => Promise<Json>): Promise<void> {
  let body: Json;
  try {
    body = await make();
  } catch (err) {
    console.error("followUp failed:", err);
    body = errorReply(err);
  }
  await patchOriginal(appId, token, body);
}

async function postFollowUp(appId: string, token: string, body: Json): Promise<void> {
  await fetch(hook(appId, token), {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ allowed_mentions: NO_PINGS, ...body }),
  });
}

/** Per-person limit on the commands that call the text model or GitHub. No binding, no limit. */
async function tooFast(env: Env, userId: string): Promise<boolean> {
  if (!env.LIMITER) return false;
  try {
    return !(await env.LIMITER.limit({ key: userId })).success;
  } catch {
    return false;
  }
}

const SLOW_DOWN = notice("One moment", "You're going a little fast. Try again in a minute.", COLOR.warn);

export default {
  /** Every minute: make sure the Gateway connection (for @mentions and replies) is up. Each morning: the PR digests. */
  async scheduled(event: { cron?: string }, env: Env, ctx: ExecutionContext): Promise<void> {
    if (event?.cron === DIGEST_CRON) {
      if (env.DIGEST && env.DISCORD_BOT_TOKEN) ctx.waitUntil(runDigests(env));
      return;
    }
    if (!env.GATEWAY || !env.DISCORD_BOT_TOKEN) return;
    const stub = env.GATEWAY.get(env.GATEWAY.idFromName("lumi"));
    ctx.waitUntil(stub.fetch("https://lumi.internal/ensure").then(() => undefined, () => undefined));
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "GET") {
      // /gateway connects Lumi's chat connection if needed and says whether it's up (no secrets in the answer).
      if (new URL(request.url).pathname === "/gateway" && env.GATEWAY) {
        return env.GATEWAY.get(env.GATEWAY.idFromName("lumi")).fetch("https://lumi.internal/status");
      }
      return new Response("Lumi is running.", { status: 200 });
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    // GitHub's organisation webhook: welcome each pull request the moment it opens.
    if (new URL(request.url).pathname === "/github") return onGitHub(request, env);
    const body = await request.text();
    if (!(await verify(request, body, env.DISCORD_PUBLIC_KEY))) return new Response("Bad signature", { status: 401 });

    const interaction = JSON.parse(body) as Json;
    if (interaction.type === 1) return json({ type: 1 }); // PING

    const data = interaction.data || {};
    const appId = interaction.application_id, token = interaction.token;
    const who = asker(interaction);
    const reply = (content: Json) => json({ type: 4, data: { allowed_mentions: NO_PINGS, ...content } });
    const deferred = (make: () => Promise<Json>, privately = false) => {
      ctx.waitUntil(followUp(appId, token, make));
      return json(privately ? { type: 5, data: { flags: EPHEMERAL } } : { type: 5 }); // "Lumi is thinking…"
    };

    // Confirm / Cancel buttons from before changes ran straight away; kept so old messages still work.
    if (interaction.type === 3) {
      const id = String(data.custom_id || "");
      const [kind, ...rest] = id.split(":");
      const owner = kind === "ask-ok" ? rest[1] : kind === "ask-no" ? rest[0] : undefined;
      if (owner && owner !== who.id) return reply(notice("Not yours", "Only the person who asked can confirm or cancel this.", COLOR.warn));
      if (kind === "ask-no") {
        return json({ type: 7, data: { content: "", embeds: [card({ title: "Cancelled", description: "Nothing was changed.", color: COLOR.warn })], components: [] } });
      }
      if (kind === "ask-ok") {
        const raws = actionsFrom(interaction.message);
        if (!raws.length) return reply(notice("That has expired", "Ask again with `/ask`.", COLOR.warn));
        const thread = String(rest[0] || "").replace(/\D/g, "");
        ctx.waitUntil(confirm(env, appId, token, raws, tier(interaction.member, env), who, thread));
        // Remove the buttons at once, so a second press can't run the changes twice.
        return json({ type: 7, data: { content: "Working on it…", embeds: interaction.message.embeds, components: [] } });
      }
      return reply(notice("That button has expired", "Ask again with `/ask`.", COLOR.warn));
    }

    if (interaction.type !== 2) return reply(notice("Unsupported", "I don't know how to handle that yet.", COLOR.warn));

    // Message command: right-click → Apps → Ask Lumi.
    if (data.type === 3) {
      if (await tooFast(env, who.id)) return reply(SLOW_DOWN);
      const message = data.resolved?.messages?.[data.target_id];
      const channel = interaction.channel || {};
      if (THREAD_TYPES.includes(channel.type) && env.DISCORD_BOT_TOKEN) {
        // In a thread, a reply to the conversation: public, and aware of what was said before.
        return deferred(async () => aboutReply(env, message, await threadHistory(env, String(channel.id), appId)));
      }
      return deferred(() => aboutReply(env, message), true);
    }

    switch (data.name) {
      case "help":
        return reply(helpReply(canEdit(tier(interaction.member, env))));
      case "ideas":
        return reply(ideasReply(env));
      case "links":
        return reply(linksReply(env));
      case "status":
        return deferred(() => statusReply(env));
      case "warmups":
        return deferred(() => warmupsReply(env, option(data, "project")));
      case "changelog":
        return deferred(() => changelogReply(env, option(data, "project") || "crumb"));
      case "ask": {
        const question = String(option(data, "question") || "").trim();
        if (!question) return reply(notice("Ask me something", "Try `/ask how do I start contributing?`"));
        if (await tooFast(env, who.id)) return reply(SLOW_DOWN);
        const privately = Boolean(option(data, "private"));
        ctx.waitUntil(ask(env, interaction, question, tier(interaction.member, env), privately));
        return json(privately ? { type: 5, data: { flags: EPHEMERAL } } : { type: 5 });
      }
      default:
        return reply({ ...helpReply(), content: "I don't know that command yet. Here's what I can do:" });
    }
  },
};
