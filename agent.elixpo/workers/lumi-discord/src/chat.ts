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
import { THREAD_FOR, THREAD_TYPES, answerCard, bot, resolveMentions } from "./discord.ts";
import { addFiles, fileBlocks, keepLines, readFiles, readThread } from "./sources.ts";
import type { Env, Json } from "./env.ts";
import { tierFromRoles } from "./github.ts";
import { runPlanned } from "./post.ts";
import { NO_PINGS, UserError, clip } from "./ui.ts";

/** True when the message is for Lumi: it mentions her or replies to her, in a server, from a person. */
export function forLumi(msg: Json, me: string): boolean {
  if (!msg?.guild_id || msg.author?.bot || msg.webhook_id || !me) return false;
  const mentioned = (msg.mentions || []).some((u: Json) => u.id === me);
  const replied = msg.referenced_message?.author?.id === me;
  return mentioned || replied;
}

/** The message without Lumi's mention, with other @mentions resolved to names and line breaks kept. */
export function requestText(msg: Json, me: string): string {
  const withoutMe = String(msg.content || "").replace(new RegExp(`<@!?${me}>`, "g"), "");
  return keepLines(resolveMentions(withoutMe, msg.mentions).replace(/^[ \t]+/, ""));
}

async function limited(env: Env, userId: string): Promise<boolean> {
  if (!env.LIMITER) return false;
  try {
    return !(await env.LIMITER.limit({ key: userId })).success;
  } catch {
    return false;
  }
}

const TYPING_INTERVAL_MS = 8000;

/** Sends the typing indicator now and every 8 seconds until the returned stop function is called. */
export function keepTyping(env: Env, channel: string): () => void {
  const ping = () => {
    void bot(env, "POST", `/channels/${channel}/typing`).catch(() => undefined);
  };
  ping();
  const id = setInterval(ping, TYPING_INTERVAL_MS);
  return () => clearInterval(id);
}

export async function onMessage(env: Env, msg: Json, me: string): Promise<void> {
  if (!forLumi(msg, me) || !env.DISCORD_BOT_TOKEN) return;
  const text = requestText(msg, me);
  const request = text || (msg.attachments?.length ? "(see the attached file)" : "hi");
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
        name: clip(`💬 ${request.replace(/\s+/g, " ")}`, 100), auto_archive_duration: 1440,
      });
      target = String(made.id);
      inPlace = false;
    } catch {
      // can't open a thread here: reply in place
    }
  }
  const stopTyping = keepTyping(env, target);
  try {
    // In a thread: the thread (with its first message). In a channel: the last few messages before this one.
    const thread = inThread
      ? await readThread(env, target, me, msg.id, { parent: String(channel.parent_id || "") })
      : await readThread(env, String(msg.channel_id), me, msg.id, { limit: 10, before: String(msg.id) });
    const files = await readFiles(msg.attachments);
    const sources = addFiles({ ...thread.sources, this: text }, files);
    const who = { id: String(msg.author.id), name: String(msg.author.global_name || msg.author.username || "someone") };
    const p = await plan(env, files.length ? `${request}\n\n${fileBlocks(files)}` : request, t, thread.history, who.id);
    // GitHub changes and posts run straight away (no confirmation); the results go under her reply.
    const done = p.actions.length ? await runPlanned(env, p.actions, t, who, String(msg.guild_id || ""), sources) : [];
    const outcome = p.digest ? await digestAction(env, p.digest.do, who, channel, p.digest.github) : "";
    await reply(answerCard([p.reply, outcome, ...done].filter(Boolean).join("\n"), []), target, inPlace);
  } catch (err) {
    console.error("chat failed:", err);
    const reason = err instanceof UserError ? ` (${err.message})` : "";
    await reply({ content: `-# I tripped over some bamboo${reason}. Try again in a minute.` }, target, inPlace);
  } finally {
    stopTyping();
  }
}
