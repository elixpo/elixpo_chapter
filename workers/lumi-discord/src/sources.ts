/**
 * Long material people give Lumi: pasted messages, earlier messages in the thread, and attached text
 * files (.md, .txt, code, logs, and the message.txt Discord makes from a very long paste).
 *
 * Each piece gets a label the model can refer to ({{this}}, {{m2}}, {{file:skill.md}}). When she writes
 * an issue or comment, the label is replaced with the exact text, so long material is never retyped,
 * shortened or garbled by the model.
 */

import type { Env, Json } from "./env.ts";
import { bot, resolveMentions } from "./discord.ts";
import { UA, clip } from "./ui.ts";

export type Sources = Record<string, string>;

export const MESSAGE_LIMIT = 6_000; // one earlier message in the thread
export const HISTORY_LIMIT = 24_000; // the whole thread the model sees
export const FILE_LIMIT = 20_000; // one attached file the model sees
export const REQUEST_LIMIT = 40_000; // the request with its attached files
const FILE_BYTES = 300_000;
const TEXT_FILE = /\.(md|mdx|markdown|txt|text|log|json|jsonc|ya?ml|toml|ini|cfg|csv|tsv|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|c|h|cpp|cs|rb|php|sh|bash|zsh|ps1|html|css|scss|sql|diff|patch|env\.example|xml|svg)$/i;

/** Text with its line breaks kept: only runs of spaces and extra blank lines are tidied. */
export function keepLines(text: string): string {
  return String(text || "").replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function isTextFile(a: Json): boolean {
  const type = String(a?.content_type || "");
  return Number(a?.size || 0) <= FILE_BYTES && (type.startsWith("text/") || type.includes("json") || type.includes("yaml") || TEXT_FILE.test(String(a?.filename || "")));
}

export interface File {
  name: string;
  text: string;
}

/** The text of a message's attached text files (images and large files are skipped; never throws). */
export async function readFiles(attachments: Json[] | undefined): Promise<File[]> {
  const files: File[] = [];
  for (const a of (attachments || []).filter(isTextFile).slice(0, 5)) {
    try {
      const res = await fetch(String(a.url), { headers: { "user-agent": UA }, signal: AbortSignal.timeout(8_000) });
      if (!res.ok) continue;
      const text = keepLines(await res.text());
      if (text && !text.includes("\u0000")) files.push({ name: String(a.filename || "file.txt"), text });
    } catch {
      // unreadable: leave it out
    }
  }
  return files;
}

/** Files as blocks for the model, each labelled so it can be inserted exactly. */
export function fileBlocks(files: File[]): string {
  return files.map((f) => `FILE ${f.name} (insert exactly with {{file:${f.name}}}):\n<<<\n${clip(f.text, FILE_LIMIT)}\n>>>`).join("\n\n");
}

export function addFiles(sources: Sources, files: File[]): Sources {
  for (const f of files) sources[`file:${f.name}`] = f.text;
  return sources;
}

/** Replaces {{this}}, {{m2}} and {{file:NAME}} with the exact text they stand for; unknown labels stay. */
export function fill(text: string, sources: Sources): string {
  return text.replace(/\{\{\s*(this|m\d+|file:[^}]+?)\s*\}\}/g, (whole, key: string) => sources[key.trim()] ?? whole);
}

/**
 * The last messages of a thread, oldest first, as "[m1] name: text" (line breaks kept), with their
 * attached text files; and the sources the labels stand for.
 */
export async function readThread(env: Env, channelId: string, appId: string, skip = ""): Promise<{ history: string; sources: Sources }> {
  const sources: Sources = {};
  if (!env.DISCORD_BOT_TOKEN || !channelId) return { history: "", sources };
  try {
    const messages: Json[] = (await bot(env, "GET", `/channels/${channelId}/messages?limit=15`)).reverse();
    const lines: string[] = [];
    let n = 0;
    for (const m of messages) {
      if (m.id === skip) continue;
      const text = keepLines(resolveMentions(String(m.content || ""), m.mentions));
      const files = m.author?.bot ? [] : await readFiles(m.attachments);
      if (!text && !files.length) continue;
      const label = `m${++n}`;
      const who = m.author?.id === appId || m.author?.bot ? "Lumi" : m.author?.global_name || m.author?.username || "someone";
      sources[label] = text;
      addFiles(sources, files);
      lines.push(`[${label}] ${who}: ${clip(text, MESSAGE_LIMIT)}${files.length ? `\n${fileBlocks(files)}` : ""}`);
    }
    return { history: lines.join("\n\n"), sources };
  } catch {
    return { history: "", sources };
  }
}
