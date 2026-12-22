/** Talking to Discord as the bot (threads, messages, history) and the shared answer and confirmation shapes. */

import { TEAM_PINGS } from "./team.ts";
import type { Env, Json } from "./env.ts";
import { type Action, actionEmbed } from "./github.ts";
import { EPHEMERAL, UA, actions, clip, plainAnswer } from "./ui.ts";

/** The answer as plain text, plus a small note on anything Lumi refused to plan. */
export function answerCard(reply: string, refused: string[]): Json {
  return {
    ...plainAnswer("", reply || "Done thinking, but I have nothing to add.", [...new Set(refused)].join(" ")),
    allowed_mentions: TEAM_PINGS,
  };
}

/** The private confirmation: one card per action and Confirm / Cancel. Discord allows 6000 characters in all. */
export function confirmMessage(planned: Action[], thread = "", asker = ""): Json {
  const budget = Math.floor(4800 / Math.max(planned.length, 1));
  const what = planned.length === 1 ? "this change" : `these ${planned.length} changes`;
  // From /ask the confirmation is private. From a chat reply it is public, so the buttons name the asker.
  const tag = asker ? `:${asker}` : "";
  return {
    content: asker ? `<@${asker}>, **confirm ${what}?** Only you can press the buttons.` : `**Confirm ${what}?** Only you can see this.`,
    embeds: planned.map((a) => actionEmbed(a, budget)),
    components: actions(["Confirm", thread || asker ? `ask-ok:${thread}${tag}` : "ask-ok", 3, "✅"], ["Cancel", `ask-no${tag}`, 2]),
    ...(asker ? {} : { flags: EPHEMERAL }),
  };
}

/** A Discord API call as the bot (threads need it; interactions can't open them). */
export async function bot(env: Env, method: string, path: string, body?: unknown): Promise<Json> {
  const res = await fetch(`https://discord.com/api/v10${path}`, {
    method,
    headers: { authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "content-type": "application/json", "user-agent": UA },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`Discord answered ${res.status}`);
  return res.status === 204 ? {} : res.json();
}

export const THREAD_TYPES = [10, 11, 12];
// Text channels (0) get public threads (11); announcement channels (5) get announcement threads (10).
export const THREAD_FOR: Record<number, number> = { 0: 11, 5: 10 };

/** The last messages of a thread as "name: text" lines, oldest first, so Lumi can follow the conversation. */
export async function threadHistory(env: Env, channelId: string, appId: string, skip = ""): Promise<string> {
  if (!env.DISCORD_BOT_TOKEN || !channelId) return "";
  try {
    const messages: Json[] = await bot(env, "GET", `/channels/${channelId}/messages?limit=15`);
    return messages.reverse()
      .filter((m) => m.id !== skip && String(m.content || "").trim())
      .map((m) => `${m.author?.id === appId || m.author?.bot ? "Lumi" : m.author?.global_name || m.author?.username || "someone"}: ${clip(String(m.content).replace(/\s+/g, " "), 400)}`)
      .join("\n");
  } catch {
    return "";
  }
}

