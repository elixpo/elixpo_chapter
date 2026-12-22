/**
 * Lumi in normal chat: someone @mentions her, or replies to one of her messages.
 * The Gateway (src/gateway.ts) hands every new message here; everything else is ignored, so a busy
 * server costs nothing beyond the connection.
 *
 * - In a text channel, Lumi opens a thread on that message and answers there.
 * - In a thread, she reads the recent conversation and replies to the message.
 * - Planned GitHub changes are shown with Confirm / Cancel buttons that only the asker can press.
 */

import { plan } from "./ai.ts";
import { digestAction } from "./digest.ts";
import { THREAD_FOR, THREAD_TYPES, answerCard, bot, threadHistory } from "./discord.ts";
import type { Env, Json } from "./env.ts";
import { applyActions, tierFromRoles } from "./github.ts";
import { NO_PINGS, clip } from "./ui.ts";

/** True when the message is for Lumi: it mentions her or replies to her, in a server, from a person. */
export function forLumi(msg: Json, me: string): boolean {
  if (!msg?.guild_id || msg.author?.bot || msg.webhook_id || !me) return false;
  const mentioned = (msg.mentions || []).some((u: Json) => u.id === me);
  const replied = msg.referenced_message?.author?.id === me;
  return mentioned || replied;
}

/** The message without Lumi's mention. */
export function requestText(msg: Json, me: string): string {
  return String(msg.content || "").replace(new RegExp(`<@!?${me}>`, "g"), "").replace(/\s+/g, " ").trim();
}

async function limited(env: Env, userId: string): Promise<boolean> {
  if (!env.LIMITER) return false;
  try {
    return !(await env.LIMITER.limit({ key: userId })).success;
  } catch {
    return false;
  }
}

export async function onMessage(env: Env, msg: Json, me: string): Promise<void> {
  if (!forLumi(msg, me) || !env.DISCORD_BOT_TOKEN) return;
  const request = requestText(msg, me) || "hi";
  const reply = (body: Json, target: string, inPlace: boolean) =>
    bot(env, "POST", `/channels/${target}/messages`, {
      allowed_mentions: NO_PINGS,
      ...body,
      ...(inPlace ? { message_reference: { message_id: msg.id, fail_if_not_exists: false } } : {}),
    });

  if (await limited(env, msg.author.id)) {
    await reply({ content: "-# Easy there, I'm only one panda. Try again in a minute." }, msg.channel_id, true);
    return;
  }

  const t = tierFromRoles(msg.member?.roles, env);
  const channel = await bot(env, "GET", `/channels/${msg.channel_id}`);
  const inThread = THREAD_TYPES.includes(channel.type);
  let target = String(msg.channel_id);
  let inPlace = true;
  if (!inThread && THREAD_FOR[channel.type]) {
    try {
      const made = await bot(env, "POST", `/channels/${msg.channel_id}/messages/${msg.id}/threads`, {
        name: clip(`💬 ${request}`, 100), auto_archive_duration: 1440,
      });
      target = String(made.id);
      inPlace = false;
    } catch {
      // can't open a thread here: reply in place
    }
  }
  await bot(env, "POST", `/channels/${target}/typing`).catch(() => undefined);

  const history = inThread ? await threadHistory(env, target, me, msg.id) : "";
  const who = { id: String(msg.author.id), name: String(msg.author.global_name || msg.author.username || "someone") };
  try {
    const p = await plan(env, request, t, history, who.id);
    // GitHub changes run straight away (no confirmation); the results go under her reply.
    const done = p.actions.length ? await applyActions(env, p.actions, t, who) : [];
    const outcome = p.digest ? await digestAction(env, p.digest.do, who, channel, p.digest.github) : "";
    await reply(answerCard([p.reply, outcome, ...done].filter(Boolean).join("\n"), []), target, inPlace);
  } catch (err) {
    await reply({ content: `-# I tripped over some bamboo (${(err as Error).message}). Try again in a minute.` }, target, inPlace);
  }
}
