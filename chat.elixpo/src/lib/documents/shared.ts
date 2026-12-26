/** What the browser, the Worker and the tests agree on about attached files. No imports. */

const MB = 1024 * 1024;

export const DOCUMENT_LIMITS = {
  bytes: 10 * MB,
  pages: 2000,
  characters: 3_000_000,
  /** Pages without text that are read from their picture, for one file. */
  scanned: 20,
};

export type Unit = "page" | "slide" | "sheet" | "part" | "lines";
export const UNITS: Unit[] = ["page", "slide", "sheet", "part", "lines"];

export interface DocumentPage {
  page: number;
  /** How a reply names this place: "p. 12", "slide 4", "Sales, rows 1 to 40". */
  label: string;
  text: string;
}

export interface DocumentText {
  unit: Unit;
  pages: DocumentPage[];
  scanned: number;
  /** What was left out, for the person and the model. */
  note: string;
}

/** A file that cannot be used, with a message for the person. */
export class DocumentError extends Error {}

export const DOCUMENT_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
} as const;
export type DocumentType = keyof typeof DOCUMENT_TYPES;

export const documentType = (mime: string) =>
  (Object.keys(DOCUMENT_TYPES) as DocumentType[]).find((type) => DOCUMENT_TYPES[type] === mime);

/** Characters that would break storage or hide text: controls other than tab and new line, and lone surrogates. */
export const cleanText = (value: string) =>
  value
    .replace(/\r\n?/g, "\n")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: removing them is the point
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/g, "")
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, "\ufffd");

/** Splits text at line ends into pieces of about `size` characters. Joined, they are the text again. */
export function splitText(text: string, size: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > size * 1.25) {
    const window = rest.slice(0, size);
    const cuts = [window.lastIndexOf("\n\n") + 2, window.lastIndexOf("\n") + 1, window.lastIndexOf(". ") + 2];
    let cut = cuts.find((at) => at > size / 2) ?? size;
    // Never between the two halves of one character.
    if (/[\ud800-\udbff]/.test(rest[cut - 1])) cut--;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) out.push(rest);
  return out;
}

/** A text or code file as blocks of numbered lines, for files too long to show whole. */
export function linesOf(text: string): DocumentPage[] {
  let line = 1;
  return splitText(text, 4000).map((body, index) => {
    const lines = body.split("\n").length - (body.endsWith("\n") ? 1 : 0);
    const label = `lines ${line} to ${line + Math.max(lines, 1) - 1}`;
    line += body.split("\n").length - 1;
    return { page: index + 1, label, text: body };
  });
}

/** Finds the page a citation means. `at` is what follows the file name in "(report.pdf, p. 12)". */
export function locate(labels: string[], at: string): number {
  const wanted = at
    .trim()
    .toLowerCase()
    .replace(/^(sheet|page|pages|pp\.?|p\.?)\s+/, (word) => (word.startsWith("sheet") ? "" : "p. "))
    .replace(/^["“']|["”']$/g, "");
  const known = labels.map((label) => label.toLowerCase());
  const exact = known.indexOf(wanted);
  if (exact !== -1) return exact + 1;
  const [first] = /\d+/.exec(wanted) ?? [];
  if (wanted.startsWith("line") && first) {
    const block = known.findIndex((label) => Number(/to (\d+)/.exec(label)?.[1]) >= Number(first));
    return block + 1 || 1;
  }
  const row = /^(.*?),? rows? (\d+)/.exec(wanted);
  if (row) {
    const block = known.findIndex(
      (label) => label.startsWith(`${row[1]},`) && Number(/ to (\d+)$/.exec(label)?.[1]) >= Number(row[2]),
    );
    if (block !== -1) return block + 1;
  }
  const named = known.findIndex((label) => label.startsWith(wanted) && !/^(p\.|slide|part)/.test(wanted));
  if (named !== -1) return named + 1;
  return first ? Math.min(Math.max(Number(first), 1), labels.length) : 1;
}
