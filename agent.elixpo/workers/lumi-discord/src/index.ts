/**
 * Lumi: Elixpo's Discord bot, as an HTTP interactions endpoint on Cloudflare Workers.
 *
 * Discord POSTs each slash command here. Lumi verifies the Ed25519 signature,
 * answers read-only commands from public data (status.elixpo.com, GitHub, the
 * GSoC site) and never changes anything. Feeds (#status, #pr-updates) are
 * posted separately through channel webhooks.
 */

interface Env {
  DISCORD_PUBLIC_KEY: string;
  GITHUB_TOKEN?: string; // optional: raises the GitHub rate limit; needs no scopes
  GITHUB_ORG: string;
  STATUS_FEED: string;
  GSOC_SITE: string;
}

type Json = Record<string, any>;

const UA = "elixpo-lumi (+https://github.com/elixpo/agent.elixpo)";
const GREEN = 0x0b623c;
const NO_PINGS = { parse: [] as string[] };

// Repos the /changelog and /warmups commands accept (public repos only).
export const PROJECTS: Record<string, string> = {
  crumb: "crumb.elixpo",
  lixblogs: "blogs.elixpo",
  lixsketch: "sketch.elixpo",
  falera: "falera",
  accounts: "accounts.elixpo",
  mails: "mails.elixpo",
  elixpo: "elixpo",
  agent: "agent.elixpo",
  status: "status.elixpo",
  gsoc: "gsoc",
};

// From elixpo/gsoc content/ideas/*.md (slug, title, project).
export const IDEAS: [string, string, string][] = [
  ["oreo-badge-simulator", "Falera Simulator: FaleraOS and its CLI without a badge", "Falera"],
  ["falera-update-trust", "FaleraOS update trust: signed OTA and App Store", "Falera"],
  ["crumb-sandbox", "Crumb Sandbox: one policy for everything an agent runs", "Crumb"],
  ["crumb-connector-contract", "Crumb connector contract and offline conformance kit", "Crumb"],
  ["lixblogs-read-access-policy", "LixBlogs Access Policy: one read rule for every route", "LixBlogs"],
  ["lixsketch-agent-editing", "LixSketch collaborative agent editing", "LixSketch"],
  ["accessible-lixsketch-canvas", "Accessible LixSketch canvas", "LixSketch"],
  ["lixblogs-markdown-converter", "LixBlogs Markdown converter: one round trip for every path", "LixBlogs"],
];

// Mentors per idea, from each idea's frontmatter on gsoc.elixpo.com (hours, difficulty, primary / backup).
export const IDEA_FACTS: Record<string, [number, string, string]> = {
  "oreo-badge-simulator": [175, "Intermediate", "Ayushman / Vivek"],
  "falera-update-trust": [175, "Hard", "Ayushman / Divyanshu"],
  "crumb-sandbox": [350, "Hard", "Ayushman / Vivek"],
  "crumb-connector-contract": [175, "Hard", "Vivek / Ayushman"],
  "lixblogs-read-access-policy": [350, "Hard", "Vivek / Divyanshu"],
  "lixsketch-agent-editing": [175, "Intermediate", "Ayushman / Divyanshu"],
  "accessible-lixsketch-canvas": [175, "Intermediate", "Divyanshu / Vivek"],
  "lixblogs-markdown-converter": [90, "Intermediate", "Divyanshu / Souvik"],
};

const BRAND = "https://elixpo.com/brand/icons";
const ELIXPO_ICON = `${BRAND}/elixpo.com.webp`;

// Look of each project: logo, colour and emoji. Keys match PROJECTS.
export const LOOK: Record<string, { icon: string; color: number; emoji: string; name: string }> = {
  crumb: { icon: "https://crumb.elixpo.com/icon-512.png", color: 0xb7410e, emoji: "🦀", name: "Crumb" },
  lixblogs: { icon: `${BRAND}/blogs.elixpo.webp`, color: 0x6b5bd2, emoji: "✍️", name: "LixBlogs" },
  lixsketch: { icon: `${BRAND}/sketch.elixpo.webp`, color: 0xe91e8c, emoji: "🎨", name: "LixSketch" },
  falera: { icon: `${BRAND}/oreo.elixpo.webp`, color: 0x2d9cdb, emoji: "🐼", name: "Falera" },
  accounts: { icon: `${BRAND}/accounts.elixpo.webp`, color: 0x0b623c, emoji: "🔐", name: "Accounts" },
  mails: { icon: `${BRAND}/mail.elixpo.webp`, color: 0x0b623c, emoji: "✉️", name: "Mails" },
  elixpo: { icon: ELIXPO_ICON, color: 0x0b623c, emoji: "🏠", name: "Elixpo" },
  agent: { icon: `${BRAND}/agent.elixpo.webp`, color: 0x0b623c, emoji: "🤖", name: "Elixpoo" },
  status: { icon: `${BRAND}/admin.elixpo.webp`, color: 0x0b623c, emoji: "📡", name: "Status" },
  gsoc: { icon: "https://gsoc.elixpo.com/icon-512.png", color: 0x0b623c, emoji: "🌱", name: "GSoC site" },
};

const COLOR = { brand: 0x0b623c, ok: 0x2ea043, warn: 0xd9a21b, down: 0xda3633, info: 0x4f7bd9 };
const HEALTH: Record<string, [string, string]> = {
  operational: ["🟢", "Operational"],
  degraded: ["🟡", "Degraded"],
  outage: ["🔴", "Down"],
  idle: ["⚪", "No traffic"],
};

/** Discord renders <t:…:R> as "2 days ago" in each reader's own time zone. */
export const ago = (iso: string) => `<t:${Math.floor(Date.parse(iso) / 1000)}:R>`;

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

function option(data: Json, name: string): string | undefined {
  return (data.options || []).find((o: Json) => o.name === name)?.value;
}

interface Card {
  title: string;
  description?: string;
  url?: string;
  color?: number;
  thumbnail?: string;
  fields?: Json[];
  footer?: string;
}

/** One consistent card: Elixpo as the author, a coloured edge, optional logo, fields and a timestamp. */
export function card(c: Card): Json {
  return {
    author: { name: "Elixpo", icon_url: ELIXPO_ICON },
    title: c.title.slice(0, 256),
    url: c.url,
    description: c.description?.slice(0, 4096),
    color: c.color ?? COLOR.brand,
    thumbnail: c.thumbnail ? { url: c.thumbnail } : undefined,
    fields: (c.fields || []).slice(0, 25),
    footer: { text: c.footer || "Elixpo", icon_url: ELIXPO_ICON },
    timestamp: new Date().toISOString(),
  };
}

/** A row of link buttons (up to five per row). */
export function buttons(...links: [string, string, string?][]): Json[] {
  const rows: Json[] = [];
  for (let i = 0; i < links.length; i += 5) {
    rows.push({
      type: 1,
      components: links.slice(i, i + 5).map(([label, url, emoji]) => ({
        type: 2, style: 5, label, url, ...(emoji ? { emoji: { name: emoji } } : {}),
      })),
    });
  }
  return rows;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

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
        : "No open, unassigned warm-ups right now. Ask in the warm-up channel and a mentor will point you to one.",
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

export function helpReply(): Json {
  const cmds: [string, string][] = [
    ["/status", "Health and 24-hour uptime of every Elixpo service."],
    ["/warmups [project]", "Open, unassigned warm-up issues, newest first."],
    ["/changelog <project>", "The latest merged pull requests in a project."],
    ["/ideas", "Elixpo's GSoC 2027 project ideas, with hours, level and mentors."],
    ["/links", "Buttons for every Elixpo link you need."],
  ];
  return {
    embeds: [card({
      title: "👋 Hi from Elixpo",
      description: "Elixpo's server assistant. It only reads public data and never changes anything.",
      thumbnail: ELIXPO_ICON,
      fields: cmds.map(([name, value]) => ({ name, value })),
    })],
    flags: 64,
  };
}

function errorReply(message: string): Json {
  return { embeds: [card({ title: "Something went wrong", color: COLOR.down, description: `I couldn't fetch that just now (${message}). Try again in a minute.` })] };
}

async function followUp(appId: string, token: string, make: () => Promise<Json>): Promise<void> {
  let body: Json;
  try {
    body = await make();
  } catch (err) {
    body = errorReply((err as Error).message);
  }
  await fetch(`https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`, {
    method: "PATCH",
    headers: { "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({ allowed_mentions: NO_PINGS, ...body }),
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "GET") return new Response("Lumi is running.", { status: 200 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const body = await request.text();
    if (!(await verify(request, body, env.DISCORD_PUBLIC_KEY))) return new Response("Bad signature", { status: 401 });

    const interaction = JSON.parse(body) as Json;
    if (interaction.type === 1) return json({ type: 1 }); // PING
    if (interaction.type !== 2) return json({ type: 4, data: { content: "Unsupported interaction.", flags: 64 } });

    const data = interaction.data || {};
    const reply = (content: Json) => json({ type: 4, data: { allowed_mentions: NO_PINGS, ...content } });
    const deferred = (make: () => Promise<Json>) => {
      ctx.waitUntil(followUp(interaction.application_id, interaction.token, make));
      return json({ type: 5 }); // "Lumi is thinking…"
    };

    switch (data.name) {
      case "help":
        return reply(helpReply());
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
      default:
        return reply({ ...helpReply(), content: "I don't know that command yet. Here's what I can do:" });
    }
  },
};
