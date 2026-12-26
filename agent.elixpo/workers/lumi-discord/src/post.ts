/**
 * Lumi posts a message in another channel for a mentor or admin ("tag Vivek in #mentors and pass this on").
 * The channel must be a text or announcement channel of the same server. Only the core team can be
 * tagged, and the post names who asked. Every post is logged to #mod-log.
 */

import { bot } from "./discord.ts";
import type { Env, Json } from "./env.ts";
import { type Tier, applyActions, audit, canEdit } from "./github.ts";
import { type Sources, fill } from "./sources.ts";
import { TEAM, fixTeamTags, member } from "./team.ts";
import { clip } from "./ui.ts";

export const POST_HELP =
  'post {"channel","text","tag":[...],"replace"}: post a message in another channel of this server. channel: its name without emoji, like "mentors". ' +
  "text: the message retold in your own voice as Lumi passing it on: greet who it's for, say who it's from by name, and turn the asker's \"I\", \"me\" and \"my\" into their name " +
  "(\"I've added you as reviewer\" becomes \"Ayushman has added you as a reviewer\"). Keep every fact, number, name, repo and PR number. " +
  "Only when they ask for their exact words (\"post exactly\", \"quote me\") use {{this}} or {{m2}}. tag: team names to ping, like [\"Divyanshu\"]. " +
  "replace: the link of a message you posted earlier (from your ✅ Posted in line) to rewrite that post instead of posting again.";

const TEXT_CHANNELS = [0, 5];

/** A channel name without its emoji and separator: "🧑‍🏫│mentors" → "mentors". */
export function bareName(name: string): string {
  return name.toLowerCase().replace(/^[^a-z0-9]+/, "").trim();
}

/** The server's text channel that best matches what the model named, if exactly one does. */
export function findChannel(channels: Json[], asked: string): Json | undefined {
  const want = bareName(asked.replace(/^#/, ""));
  if (!want) return undefined;
  const text = channels.filter((c) => TEXT_CHANNELS.includes(c.type));
  const exact = text.filter((c) => bareName(String(c.name)) === want);
  if (exact.length === 1) return exact[0];
  const partial = text.filter((c) => bareName(String(c.name)).includes(want));
  return partial.length === 1 ? partial[0] : undefined;
}

/** Runs one planned post. Returns a line for Lumi's reply. */
export async function postAction(env: Env, raw: Json, t: Tier, who: { id: string; name: string }, guildId: string, sources: Sources = {}): Promise<string> {
  if (!canEdit(t)) return "⛔ Only mentors and admins can ask me to post in other channels.";
  const text = clip(fixTeamTags(fill(String(raw?.text || ""), sources)).trim(), 1800);
  if (!text) return "❓ What should I post?";
  if (!guildId) return "⚠️ I can only post inside the server.";
  const tagged = (Array.isArray(raw?.tag) ? raw.tag : [])
    .map((name: unknown) => member(String(name)))
    .filter((m: unknown): m is (typeof TEAM)[number] => Boolean(m));
  const ids = [...new Set(tagged.map((m: (typeof TEAM)[number]) => m.id))];
  const lead = ids.filter((id) => !text.includes(`<@${id}>`)).map((id) => `<@${id}>`).join(" ");
  const message = {
    content: `${lead ? `${lead} ` : ""}${text}\n-# From ${who.name}, through Lumi`,
    allowed_mentions: { parse: [], users: TEAM.map((m) => m.id) },
  };
  // "Rewrite that post": edit Lumi's own earlier message (Discord only lets her edit her own) instead of posting twice.
  const old = String(raw?.replace || "").match(/discord\.com\/channels\/(\d+)\/(\d+)\/(\d+)/);
  if (old && old[1] === guildId) {
    await bot(env, "PATCH", `/channels/${old[2]}/messages/${old[3]}`, message);
    const url = `https://discord.com/channels/${guildId}/${old[2]}/${old[3]}`;
    const done = `Rewrote the post in <#${old[2]}>`;
    await audit(env, who, t, done, url);
    return `✅ [${done}](<${url}>)`;
  }
  const channel = findChannel(await bot(env, "GET", `/guilds/${guildId}/channels`), String(raw?.channel || ""));
  if (!channel) return `❓ Which channel? I couldn't find exactly one called "${clip(String(raw?.channel || "?"), 40)}".`;
  const sent = await bot(env, "POST", `/channels/${channel.id}/messages`, message);
  const url = `https://discord.com/channels/${guildId}/${channel.id}/${sent.id}`;
  const done = `Posted in #${bareName(String(channel.name))}`;
  await audit(env, who, t, done, url);
  return `✅ [${done}](<${url}>)`;
}

/**
 * Runs everything Lumi planned: GitHub changes through applyActions, posts here. One line per action,
 * GitHub ones first.
 */
export async function runPlanned(env: Env, raws: Json[], t: Tier, who: { id: string; name: string }, guildId: string, sources: Sources = {}): Promise<string[]> {
  const posts = raws.filter((a) => a?.tool === "post").slice(0, 2);
  const github = raws.filter((a) => a?.tool !== "post");
  const lines = github.length ? await applyActions(env, github, t, who, sources) : [];
  for (const p of posts) {
    try {
      lines.push(await postAction(env, p, t, who, guildId, sources));
    } catch (err) {
      lines.push(`⚠️ I couldn't post that (${(err as Error).message}).`);
    }
  }
  return lines;
}
