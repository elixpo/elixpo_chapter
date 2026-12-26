/** Lumi's look: one card shape, link and action buttons, and short notices. */

import type { Json } from "./env.ts";

export const UA = "elixpo-lumi (+https://github.com/elixpo/agent.elixpo)";
export const NO_PINGS = { parse: [] as string[] };
export const EPHEMERAL = 64;

export const BRAND = "https://elixpo.com/brand/icons";
export const ELIXPO_ICON = `${BRAND}/elixpo.com.webp`;
export const COLOR = { brand: 0x0b623c, lumi: 0x3ddc97, ok: 0x2ea043, warn: 0xd9a21b, down: 0xda3633, info: 0x4f7bd9 };

/** Discord renders <t:…:R> as "2 days ago" in each reader's own time zone. */
export const ago = (iso: string) => `<t:${Math.floor(Date.parse(iso) / 1000)}:R>`;

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export interface Card {
  title: string;
  description?: string;
  url?: string;
  color?: number;
  thumbnail?: string;
  fields?: Json[];
  footer?: string;
}

/** One consistent card: Lumi as the author, a coloured edge, optional logo, fields and a timestamp. */
export function card(c: Card): Json {
  return {
    author: { name: "Lumi · Elixpo", icon_url: ELIXPO_ICON },
    title: c.title.slice(0, 256),
    url: c.url,
    description: c.description?.slice(0, 4096),
    color: c.color ?? COLOR.brand,
    thumbnail: c.thumbnail ? { url: c.thumbnail } : undefined,
    fields: (c.fields || []).slice(0, 25),
    footer: { text: c.footer || "Lumi · Elixpo", icon_url: ELIXPO_ICON },
    timestamp: new Date().toISOString(),
  };
}

/** Rows of link buttons (up to five per row). */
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

/** One row of action buttons: [label, custom_id, style (1 blue, 2 grey, 3 green, 4 red), emoji]. */
export function actions(...items: [string, string, number, string?][]): Json[] {
  return [{
    type: 1,
    components: items.map(([label, custom_id, style, emoji]) => ({
      type: 2, style, label, custom_id, ...(emoji ? { emoji: { name: emoji } } : {}),
    })),
  }];
}

/** A short card only the person who asked can see. */
export function notice(title: string, description: string, color = COLOR.info): Json {
  return { embeds: [card({ title, description, color })], flags: EPHEMERAL };
}

/** An error whose message is safe to show directly to Discord users. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

export function errorReply(err: unknown): Json {
  const detail = err instanceof UserError ? ` (${err.message})` : "";
  return {
    embeds: [card({
      title: "Something went wrong", color: COLOR.down,
      description: `I couldn't do that just now${detail}. Try again in a minute; if it keeps failing, tell a maintainer in #help.`,
    })],
  };
}

// Channels Lumi may mention; "#help" in an answer becomes a clickable link to the channel.
export const CHANNELS: Record<string, string> = {
  rules: "1582073214232825856", general: "1582073215323480118", suggestions: "1582073218187919551",
  help: "1582073220029354195", showcase: "1582073233962705009", announcements: "1582073242032672790",
  "pr-updates": "1582074561527152831", welcome: "1582075848482361548", introductions: "1582122803207999628",
  "gsoc-2027": "1582122808815656990", "warm-up-help": "1582122812238467143", "proposal-tips": "1582122815589584926",
  crumb: "1582122824825311252", lixblogs: "1582122831402238193", lixsketch: "1582122834426073088",
  falera: "1582122837865406547", "important-links": "1582124117706936481", "review-requests": "1582124152448491571",
  "gsoc-ideas": "1582132223862116472", "find-an-issue": "1582132335657361438", events: "1582132361120841748",
  "bot-commands": "1582132434487746731", "dev-talk": "1582287572162453545",
};

/** Turns "#help" into a channel link, leaving URL fragments and issue numbers alone. */
export const linkChannels = (text: string) =>
  text.replace(/(?<![\w/])#([a-z0-9-]+)(?![\w-])/g, (all, name: string) => (CHANNELS[name] ? `<#${CHANNELS[name]}>` : all));

/** Wraps links in < > so Discord shows no preview: bare URLs and [text](url) links alike. */
export function hideLinkPreviews(text: string): string {
  return text
    .replace(/\]\((https?:\/\/[^)\s<>]+)\)/g, "](<$1>)")
    .replace(/(?<![<(\w])https?:\/\/[^\s<>()]+/g, (url) => {
      const trail = url.match(/[.,!?;:'"]+$/)?.[0] ?? "";
      return `<${url.slice(0, url.length - trail.length)}>${trail}`;
    });
}

/** No em or en dashes in Lumi's text: number ranges get a hyphen, everything else a comma. */
export function noDashes(text: string): string {
  return text
    .replace(/(\d)\s*[–—]\s*(\d)/g, "$1-$2")
    .replace(/\s*[—–]\s*/g, ", ")
    .replace(/, ([.,!?;:])/g, "$1");
}

/** Puts each sentence of a long paragraph on its own line, so answers read as short lines. Lists and code are left alone. */
export function shortLines(text: string): string {
  if (text.includes("```")) return text;
  return text
    .split("\n")
    .map((line) => (/^\s*([-*>#]|\d+\.)\s/.test(line) ? line : line.replace(/([.!?])\s+(?=[A-Z"'(*<])/g, "$1\n")))
    .join("\n");
}

/** A plain-text answer: the question quoted on one line, then the answer, within Discord's 2000 characters. */
export function plainAnswer(question: string, answer: string, note = ""): Json {
  const quote = question ? `> ${clip(question.replace(/\s+/g, " "), 200)}\n` : "";
  const tail = note ? `\n-# ${noDashes(note)}` : "";
  return { content: quote + clip(hideLinkPreviews(linkChannels(shortLines(noDashes(answer)))), 2000 - quote.length - tail.length) + tail, embeds: [] };
}
