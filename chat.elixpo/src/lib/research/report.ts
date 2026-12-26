/** Pure text work on a report: its cited sentences, what a check changes, and the final numbering. */

export interface ReportSource {
  /** The number the writer was given. */
  n: number;
  title: string;
  url: string;
  text: string;
}

export interface Claim {
  text: string;
  cites: number[];
}

type Unit = string | Claim;
interface Line {
  prefix: string;
  units: Unit[];
}

export type Verdict = { support: "yes" | "partly" | "no"; fix?: string };

export interface CheckResult {
  claims: number;
  checked: number;
  removed: number;
  corrected: number;
}

const CITE = /\[(\d{1,3})\]/g;
const citesIn = (text: string, known: Set<number>) => [
  ...new Set([...text.matchAll(CITE)].map((m) => Number(m[1])).filter((n) => known.has(n))),
];
const withoutCites = (text: string) => text.replace(/\s*\[\d{1,3}\]/g, "");

/** Only our own source links belong in a report, so addresses the writer put in are taken out. */
export function tidy(markdown: string): string {
  return markdown
    .replace(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, "$1")
    .replace(/\[\^?(\d+(?:\s*[,;]\s*\^?\d+)+)\]/g, (_, list: string) =>
      list
        .split(/[,;]/)
        .map((n) => `[${n.replace(/\D/g, "")}]`)
        .join(""),
    )
    .replace(/\[\^(\d+)\]/g, "[$1]")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, (_, text: string) => (/^\d+$/.test(text) ? `[${text}]` : text))
    .replace(/^\s*\[[^\]]+\]:\s+\S+.*$/gm, "")
    .replace(/<?https?:\/\/[^\s>)\]]+>?/g, "")
    .replace(/\n#{1,6}\s*(sources|references|bibliography)\s*\n[\s\S]*$/i, "\n")
    .trim();
}

const SHORT =
  /(?:^|[\s(])(?:[A-Z]|(?:[A-Za-z]\.)+[A-Za-z]|Dr|Mr|Mrs|Ms|Prof|St|vs|etc|No|Inc|Ltd|Co|Corp|approx|ca|Fig)\.$/;

export function sentences(text: string): string[] {
  const pieces = text.split(/(?<=[.!?]["”')*]*(?:\s*\[\d{1,3}\])*)\s+(?!\[\d)|(?<=[。！？](?:\[\d{1,3}\])*)(?!\[\d)/);
  const out: string[] = [];
  for (const piece of pieces) {
    if (!piece) continue;
    const last = out[out.length - 1];
    if (last && SHORT.test(last)) out[out.length - 1] = `${last} ${piece}`;
    else out.push(piece);
  }
  return out;
}

export function parseReport(markdown: string, sources: ReportSource[]): { lines: Line[]; claims: Claim[] } {
  const known = new Set(sources.map((s) => s.n));
  const claims: Claim[] = [];
  const lines = markdown.split("\n").map((line): Line => {
    if (/^\s*(#{1,6}\s|\|[\s:|-]+\|\s*$)/.test(line)) return { prefix: withoutCites(line), units: [] };
    const [prefix] = /^\s*(?:(?:[-*+]|\d+[.)]|>)\s+)*/.exec(line) ?? [""];
    const body = line.slice(prefix.length);
    const units = (body.startsWith("|") ? [body] : sentences(body)).map((text): Unit => {
      const cites = citesIn(text, known);
      if (!cites.length) return withoutCites(text);
      const claim = { text: withoutCites(text), cites };
      claims.push(claim);
      return claim;
    });
    return { prefix, units };
  });
  return { lines, claims };
}

/** Applies the verdicts, given per claim and source. A claim with no verdict stays and counts as not checked. */
export function applyVerdicts(claims: Claim[], verdicts: Map<string, Verdict>): CheckResult & { gone: Set<Claim> } {
  const gone = new Set<Claim>();
  const result = { claims: claims.length, checked: 0, removed: 0, corrected: 0, gone };
  claims.forEach((claim, index) => {
    const given = claim.cites.map((n) => ({ n, verdict: verdicts.get(`${index}:${n}`) }));
    const good = given.filter((g) => g.verdict?.support === "yes");
    if (good.length) {
      claim.cites = good.map((g) => g.n);
      result.checked++;
      return;
    }
    if (given.some((g) => !g.verdict)) {
      claim.cites = given.filter((g) => !g.verdict).map((g) => g.n);
      return;
    }
    result.checked++;
    const partly = given.find((g) => g.verdict?.support === "partly" && g.verdict.fix);
    const isRow = claim.text.startsWith("|");
    if (partly?.verdict?.fix && !isRow) {
      claim.text = partly.verdict.fix;
      claim.cites = [partly.n];
      result.corrected++;
    } else {
      gone.add(claim);
      result.removed++;
    }
  });
  return result;
}

const link = (url: string) =>
  url.replace(/[()<>\s]/g, (c) => encodeURIComponent(c).replace("(", "%28").replace(")", "%29"));
const safeTitle = (title: string) =>
  title
    .replace(/\s+/g, " ")
    .replace(/[[\]\\`*_<>]/g, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 160);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
export const checkText = (r: CheckResult) =>
  `${r.checked} of ${plural(r.claims, "cited claim")} checked, ${r.removed} removed${r.corrected ? `, ${r.corrected} corrected` : ""}`;

/** Puts the report together again, with sources numbered in the order they are first cited. */
export function renderReport(input: {
  title: string;
  lines: Line[];
  gone: Set<Claim>;
  sources: ReportSource[];
  notes: string[];
}): { markdown: string; used: ReportSource[] } {
  const used: ReportSource[] = [];
  const cite = (n: number) => {
    const source = input.sources.find((s) => s.n === n);
    if (!source) return "";
    if (!used.includes(source)) used.push(source);
    return `[\\[${used.indexOf(source) + 1}\\]](${link(source.url)})`;
  };
  const place = ({ text, cites }: Claim) => {
    const marks = cites.map(cite).join("");
    if (text.trimEnd().endsWith("|")) return `${text.trimEnd().slice(0, -1).trimEnd()} ${marks} |`;
    const [, body, end] = /^([\s\S]*?)([.!?。！？]*["”')*]*)\s*$/.exec(text) ?? ["", text, ""];
    return `${body} ${marks}${end}`;
  };
  const kept = input.lines.flatMap(({ prefix, units }) => {
    const left = units.filter((unit) => typeof unit === "string" || !input.gone.has(unit));
    if (units.length && !left.length) return [];
    return [prefix + left.map((unit) => (typeof unit === "string" ? unit : place(unit))).join(" ")];
  });
  // A heading that lost everything under it goes too.
  const level = (line: string) => /^(#{1,6})\s/.exec(line)?.[1].length ?? 0;
  const body = kept.filter((line, i) => {
    const own = level(line);
    if (!own) return true;
    const next = kept.slice(i + 1).find((other) => other.trim());
    return next !== undefined && (!level(next) || level(next) > own);
  });
  const text = body
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const list = used.map((s, i) => `${i + 1}. [${safeTitle(s.title) || link(s.url)}](${link(s.url)})`);
  const heading = /^#\s/.test(text) ? "" : `# ${input.title}\n\n`;
  return {
    markdown: `${heading}${text}\n\n## Sources\n\n${list.join("\n") || "No source is cited."}\n\n## How this was checked\n\n${input.notes.join("\n\n")}\n`,
    used,
  };
}
