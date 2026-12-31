/** Reads feeds and pages, and checks what the writer returns. No network here, so tests can cover it. */

export const HOSTS = { podcast: ["Lumi", "Lix"], news: ["Liza"] };
export const WORDS = { podcast: [450, 1000], news: [130, 330] };

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

export function plain(html) {
  return html
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x?[\da-f]+|\w+);/gi, decode)
    .replace(/<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x?[\da-f]+|\w+);/gi, decode)
    .replace(/\s+/g, " ")
    .trim();
}
function decode(all, name) {
  if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? all;
  const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
}

/** The address without the feed's tracking codes, so a story is recognised the next day. */
function cleanUrl(value) {
  const url = new URL(value);
  for (const key of [...url.searchParams.keys()]) if (/^(utm|at)_/.test(key)) url.searchParams.delete(key);
  return url.href;
}

/** The items of an RSS feed that have a title and a web address. */
export function parseFeed(xml, source) {
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].flatMap(([, item]) => {
    const field = (name) => plain(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)</${name}>`, "i").exec(item)?.[1] ?? "");
    const [title, url] = [field("title"), field("link")];
    if (!title || !/^https?:\/\//.test(url) || !URL.canParse(url)) return [];
    return [
      {
        title,
        url: cleanUrl(url),
        source,
        about: field("description").slice(0, 400),
        at: Date.parse(field("pubDate")) || 0,
      },
    ];
  });
}

/** The words of an article: its paragraphs, or the whole page when it has none. */
export function articleText(html) {
  const paragraphs = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map(([, p]) => plain(p))
    .filter((p) => p.length > 40);
  return (paragraphs.length > 2 ? paragraphs.join("\n") : plain(html)).slice(0, 12_000);
}

/** Models like to wrap JSON in a code fence or a sentence. */
export function readJson(text) {
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from < 0 || to < from) throw new Error("The model did not return JSON");
  return JSON.parse(text.slice(from, to + 1));
}

/** Returns the script in a known shape, or says what is wrong with it. */
export function checkScript(raw, kind) {
  const text = (value, name, max) => {
    if (typeof value !== "string" || !value.trim()) throw new Error(`The script has no ${name}`);
    if (value.trim().length > max) throw new Error(`The ${name} is longer than ${max} characters`);
    return value.trim();
  };
  const segments = raw?.segments;
  if (!Array.isArray(segments) || segments.length < 2 || segments.length > 5) {
    throw new Error("The script needs 2 to 5 segments");
  }
  const script = {
    title: text(raw.title, "title", 120),
    summary: text(raw.summary, "summary", 400),
    segments: segments.map((segment) => {
      if (!Array.isArray(segment.lines) || !segment.lines.length) throw new Error("A segment has no lines");
      return {
        picture: text(segment.picture, "picture description", 380),
        lines: segment.lines.map((line) => {
          const speaker = HOSTS[kind].find((host) => host.toLowerCase() === String(line.speaker).toLowerCase());
          if (!speaker) throw new Error(`Speakers must be ${HOSTS[kind].join(" and ")}`);
          return { speaker, text: text(line.text, "line text", 1200) };
        }),
      };
    }),
  };
  const lines = script.segments.flatMap((segment) => segment.lines);
  const words = lines.reduce((sum, line) => sum + line.text.split(/\s+/).length, 0);
  const [least, most] = WORDS[kind];
  if (words < least || words > most) throw new Error(`The script has ${words} words. It needs ${least} to ${most}`);
  if (new Set(lines.map((line) => line.speaker)).size < HOSTS[kind].length) throw new Error("A host never speaks");
  return script;
}

/** Puts a start time on every line, and on every picture from its segment's first line. */
export function timeline(segments, durations) {
  let at = 0;
  let index = 0;
  const round = (seconds) => Math.round(seconds * 100) / 100;
  const lines = [];
  const images = [];
  for (const segment of segments) {
    images.push({ alt: segment.picture, start: round(at) });
    for (const line of segment.lines) {
      lines.push({ ...line, start: round(at) });
      at += durations[index++];
    }
  }
  return { lines, images, duration: round(at) };
}
