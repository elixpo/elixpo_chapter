import { getEnv } from "@/lib/server/env";
import { ProviderError } from "./pollinations";

const MAX_BYTES = 1_500_000;
const MAX_TEXT = 24_000;
const MAX_REDIRECTS = 4;

/** Refuses anything but a public web address: no IP literals, no local names. */
export function publicUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProviderError(400, "That is not a valid web address.");
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const blocked =
    !/^https?:$/.test(url.protocol) ||
    url.username !== "" ||
    url.password !== "" ||
    (url.port !== "" && url.port !== "80" && url.port !== "443") ||
    !host.includes(".") ||
    host.startsWith("[") ||
    /^[\d.]+$/.test(host) ||
    /\.(local|localhost|internal|lan|home|corp|test|arpa)$/.test(host);
  if (blocked) throw new ProviderError(400, "Only public web addresses can be opened.");
  return url;
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const decode = (value: string) =>
  value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] !== "#") return ENTITIES[code.toLowerCase()] ?? match;
    const point = Number.parseInt(code.slice(/^#x/i.test(code) ? 2 : 1), /^#x/i.test(code) ? 16 : 10);
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });

export function htmlToText(html: string): { title: string; text: string } {
  const title = decode(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").trim();
  const text = decode(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|template|head|nav|footer)\b[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<h([1-6])\b[^>]*>/gi, (_, level) => `\n\n${"#".repeat(Number(level))} `)
      .replace(/<(br|p|div|tr|section|article|ul|ol|table|blockquote|pre)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  )
    .replace(/[ \t\f\r]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

async function readLimited(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let out = "";
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    out += decoder.decode(value, { stream: true });
  }
  await reader.cancel().catch(() => {});
  return out;
}

export async function readPage(address: string, signal: AbortSignal) {
  let url = publicUrl(address);
  const standIn = process.env.NODE_ENV === "production" ? undefined : (await getEnv()).PAGES_BASE_URL;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const response = await fetch(standIn ? `${standIn}/page?url=${encodeURIComponent(url.href)}` : url, {
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      headers: { "User-Agent": "ElixpoChat/3.0", Accept: "text/html,text/plain,application/json" },
    });
    const next = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && next) {
      url = publicUrl(new URL(next, url).href);
      continue;
    }
    if (!response.ok) {
      throw new ProviderError(response.status, `The page answered with HTTP ${response.status}.`);
    }
    const type = response.headers.get("content-type") ?? "";
    if (!/text\/|json|xml/.test(type)) {
      throw new ProviderError(415, `This address is a ${type || "binary"} file, not a page.`);
    }
    const body = await readLimited(response);
    const page = /html/.test(type) ? htmlToText(body) : { title: url.hostname, text: body };
    return {
      url: url.href,
      title: page.title || url.hostname,
      text: page.text.slice(0, MAX_TEXT),
      truncated: page.text.length > MAX_TEXT,
    };
  }
  throw new ProviderError(508, "The page redirected too many times.");
}
