/**
 * The daily PR digest: each subscriber gets their own thread, and every morning Lumi posts what is
 * on their plate across Elixpo (reviews waiting on them, what's assigned to them, their open PRs).
 *
 * Everything goes through @Lumi: "send me a morning digest" (on: Lumi opens your thread, or uses the
 * thread you're in, and posts the first one), "post my digest now" (now), "stop my digest" (off).
 *
 * Subscriptions live in the LumiDigest Durable Object. The daily cron (DIGEST_CRON) sends them,
 * one person at a time so GitHub's search limit holds. Days with nothing on someone's plate stay quiet.
 */

import { THREAD_FOR, THREAD_TYPES, bot } from "./discord.ts";
import type { Env, Json } from "./env.ts";
import { repoOf, searchItems } from "./lookup.ts";
import { member } from "./team.ts";
import { ago, clip } from "./ui.ts";

export const DIGEST_CRON = "30 3 * * *"; // 09:00 in India
export const MAX_SUBSCRIBERS = 50;
const GH_USER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export interface Sub {
  user: string; // Discord user id
  name: string;
  github: string;
  thread: string; // channel or thread id the digest goes to
}

interface Storage {
  get(key: string): Promise<any>;
  put(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<boolean>;
  list(options: { prefix: string }): Promise<Map<string, unknown>>;
}

/** Holds the subscriptions: GET /list, POST /put (a Sub), POST /delete ({user}). */
export class LumiDigest {
  storage: Storage;
  constructor(state: { storage: Storage }, _env: Env) {
    this.storage = state.storage;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/list") return Response.json([...(await this.storage.list({ prefix: "sub:" })).values()]);
    const body = (await request.json().catch(() => ({}))) as Json;
    const key = `sub:${String(body.user || "").replace(/\D/g, "")}`;
    if (key === "sub:") return new Response("no user", { status: 400 });
    if (path === "/put") {
      const exists = await this.storage.get(key);
      if (!exists && (await this.storage.list({ prefix: "sub:" })).size >= MAX_SUBSCRIBERS) return new Response("full", { status: 409 });
      await this.storage.put(key, { user: body.user, name: body.name, github: body.github, thread: body.thread });
      return new Response("ok");
    }
    if (path === "/delete") return new Response((await this.storage.delete(key)) ? "ok" : "none");
    return new Response("not found", { status: 404 });
  }
}

function store(env: Env) {
  if (!env.DIGEST) throw new Error("the digest store isn't set up");
  return env.DIGEST.get(env.DIGEST.idFromName("digest"));
}

export async function subscribers(env: Env): Promise<Sub[]> {
  return (await (await store(env).fetch("https://lumi.internal/list")).json()) as Sub[];
}

async function save(env: Env, path: "/put" | "/delete", body: Json): Promise<string> {
  const res = await store(env).fetch(`https://lumi.internal${path}`, { method: "POST", body: JSON.stringify(body) });
  return res.text();
}

export interface Plate {
  review: Json[];
  assigned: Json[];
  mine: Json[];
}

/** What's open on someone's plate; null when GitHub didn't answer. */
export async function plate(env: Env, github: string, pause = 0): Promise<Plate | null> {
  const queries = [
    `is:pr is:open org:elixpo review-requested:${github}`,
    `is:open org:elixpo assignee:${github}`,
    `is:pr is:open org:elixpo author:${github}`,
  ];
  const found = [];
  for (const q of queries) {
    if (found.length && pause) await new Promise((r) => setTimeout(r, pause));
    found.push(await searchItems(env, q, 8));
  }
  if (found.some((f) => f === null)) return null;
  const [review, assigned, mine] = found.map((f) => f!.items);
  // A PR you opened and assigned to yourself shows once, under your PRs.
  const own = new Set(mine.map((it) => it.html_url));
  return { review, assigned: assigned.filter((it) => !own.has(it.html_url)), mine };
}

const line = (it: Json, by = false) =>
  `- [${repoOf(it)}#${it.number}](<${it.html_url}>) ${clip(String(it.title || ""), 80)}` +
  `${by && it.user?.login ? ` · by ${it.user.login}` : ""} · ${ago(String(it.updated_at || it.created_at))}`;

/** The digest message, or null when there's nothing to say and the run isn't forced. */
export function digestMessage(sub: Sub, p: Plate, force = false): Json | null {
  const total = p.review.length + p.assigned.length + p.mine.length;
  if (!total && !force) return null;
  const parts = [`📬 **Morning <@${sub.user}>!** Here's what's on your Elixpo plate.`];
  if (p.review.length) parts.push(`**👀 Waiting for your review (${p.review.length})**\n${p.review.map((it) => line(it, true)).join("\n")}`);
  if (p.assigned.length) parts.push(`**📌 Assigned to you (${p.assigned.length})**\n${p.assigned.map((it) => line(it)).join("\n")}`);
  if (p.mine.length) parts.push(`**🛠️ Your open PRs (${p.mine.length})**\n${p.mine.map((it) => line(it)).join("\n")}`);
  if (!total) parts.push("Nothing waiting on you right now. Enjoy the bamboo. 🎋");
  parts.push("-# Say \"@Lumi stop my digest\" to stop it, or \"@Lumi digest now\" for a fresh one.");
  return { content: clip(parts.join("\n\n"), 2000), allowed_mentions: { parse: [], users: [sub.user] } };
}

/** Builds and posts one digest. Returns what happened, for the caller to report. */
export async function sendDigest(env: Env, sub: Sub, force = false, pause = 0): Promise<"sent" | "empty" | "github" | "discord"> {
  const p = await plate(env, sub.github, pause);
  if (!p) return "github";
  const msg = digestMessage(sub, p, force);
  if (!msg) return "empty";
  try {
    await bot(env, "POST", `/channels/${sub.thread}/messages`, msg);
    return "sent";
  } catch {
    return "discord";
  }
}

/** The daily run: everyone, one at a time. Without GITHUB_TOKEN, search allows 10 a minute, so it goes slowly. */
export async function runDigests(env: Env): Promise<void> {
  const pause = env.GITHUB_TOKEN ? 500 : 6_500;
  for (const sub of await subscribers(env).catch(() => [])) {
    await sendDigest(env, sub, false, pause).catch(() => undefined);
    await new Promise((r) => setTimeout(r, pause));
  }
}

/** Where the digest goes: the thread you're in, or a new thread of yours in this channel. */
async function threadFor(env: Env, channel: Json, sub: Omit<Sub, "thread">): Promise<string> {
  if (THREAD_TYPES.includes(channel.type)) return String(channel.id);
  const name = `📬 ${sub.name}'s PR digest`;
  const make = (type: number) => bot(env, "POST", `/channels/${channel.id}/threads`, { name, type, auto_archive_duration: 10080, invitable: false });
  // A private thread where the channel allows one, otherwise a public one.
  const made = await (channel.type === 0 ? make(12).catch(() => make(11)) : make(THREAD_FOR[channel.type] ?? 11));
  await bot(env, "PUT", `/channels/${made.id}/thread-members/${sub.user}`).catch(() => undefined);
  return String(made.id);
}

/** The digest action Lumi plans from chat: on, now or off. Returns a line for her reply. */
export async function digestAction(env: Env, action: string, who: { id: string; name: string }, channel: Json, github?: string): Promise<string> {
  if (!env.DISCORD_BOT_TOKEN || !env.DIGEST) return "The digest isn't set up on this Lumi yet.";
  const known = (await subscribers(env)).find((s) => s.user === who.id);
  if (action === "off") {
    if (!known) return "You weren't subscribed.";
    await save(env, "/delete", { user: who.id });
    return "Done, no more morning digests. Your thread stays; delete it if you like.";
  }
  if (action === "now") {
    if (!known) return "You aren't subscribed yet. Ask me for a morning digest first.";
    const done = await sendDigest(env, known, true);
    return done === "sent" ? `Posted in <#${known.thread}>.` : done === "github" ? "GitHub didn't answer; try again in a minute." : "I couldn't post in your digest thread. Ask me for the digest again and I'll open a new one.";
  }
  const team = member(who.id);
  const gh = String(github || known?.github || team?.github || "").replace(/^@/, "").trim();
  if (!gh) return "Tell me your GitHub username and I'll set it up.";
  if (!GH_USER.test(gh)) return `"${clip(gh, 40)}" isn't a GitHub username.`;
  const base = { user: who.id, name: team?.name.split(" ")[0] || clip(who.name, 40), github: gh };
  // Inside a thread: that thread. Already subscribed: keep your thread. Otherwise open one here.
  let thread = known?.thread || "";
  if (THREAD_TYPES.includes(channel.type) || !thread) {
    try {
      thread = await threadFor(env, channel, base);
    } catch {
      return "I couldn't open a thread here. Try in another channel, or inside a thread.";
    }
  }
  const saved = await save(env, "/put", { ...base, thread });
  if (saved === "full") return "The digest is full right now; ask an admin.";
  const first = await sendDigest(env, { ...base, thread }, true);
  const note = first === "sent" ? "Here's your first one." : "The first one will come tomorrow morning.";
  return `${known ? "Updated" : "Subscribed"}: every morning at 09:00 IST I'll post what's on **${gh}**'s plate in <#${thread}>. ${note}`;
}
