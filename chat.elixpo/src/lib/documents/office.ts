import { cleanText, DOCUMENT_LIMITS, DocumentError, type DocumentPage, type DocumentText, splitText } from "./shared";
import { openZip, type Zip } from "./zip";

type Attributes = (name: string) => string | undefined;
interface Handlers {
  open?: (tag: string, attributes: Attributes) => void;
  close?: (tag: string) => void;
  text?: (value: string) => void;
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (value: string) =>
  value.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, code: string) => {
    if (code[0] !== "#") return NAMED[code] ?? all;
    const point = /^#x/i.test(code) ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : "";
  });

/** Walks the tags of an XML file in order. Entities from a DTD are never expanded. */
function walk(xml: string, { open, close, text }: Handlers) {
  const pattern =
    /<(\/?)([\w:.-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|([^<]+)/g;
  for (let match = pattern.exec(xml); match; match = pattern.exec(xml)) {
    const [, closing, tag, raw, empty, cdata, body] = match;
    if (tag) {
      if (closing) close?.(tag);
      else {
        open?.(tag, (name) => {
          const found = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(raw);
          return found ? decode(found[1] ?? found[2]) : undefined;
        });
        if (empty) close?.(tag);
      }
    } else if (cdata !== undefined) text?.(cdata);
    else if (body) text?.(decode(body));
  }
}

const cell = (value: string) => value.replace(/\s+/g, " ").replaceAll("|", "\\|").trim().slice(0, 2000);
const tableRow = (cells: string[]) => `| ${cells.join(" | ")} |`;

/** Relationship id to file path, as `word/_rels/document.xml.rels` lists them. */
async function relations(zip: Zip, path: string): Promise<Map<string, { target: string; type: string }>> {
  const slash = path.lastIndexOf("/");
  const folder = path.slice(0, slash);
  const xml = await zip.read(`${folder}/_rels/${path.slice(slash + 1)}.rels`);
  const out = new Map<string, { target: string; type: string }>();
  walk(xml ?? "", {
    open(tag, get) {
      const target = get("Target");
      if (tag !== "Relationship" || !target) return;
      const parts = target.startsWith("/") ? [] : folder.split("/");
      for (const step of target.split("/")) {
        if (step === "..") parts.pop();
        else if (step && step !== ".") parts.push(step);
      }
      out.set(get("Id") ?? "", { target: parts.join("/"), type: get("Type") ?? "" });
    },
  });
  return out;
}

/** The body of a Word file as text, cut where Word last put its page ends. */
function wordPages(xml: string): { pages: string[]; rendered: boolean } {
  const pages: string[] = [];
  let page = "";
  let line = "";
  let prefix = "";
  let inText = false;
  let hidden = 0;
  let tables = 0;
  let cells: string[] = [];
  let first = false;
  let rendered = false;
  let waiting = false;
  /** A page break written by the author. Word notes the same break again on the next page. */
  let forced = false;

  const endPage = () => {
    pages.push(page);
    page = "";
    waiting = false;
  };
  const turn = () => {
    if (tables) waiting = true;
    else {
      if (line.trim()) page += prefix + line;
      line = "";
      prefix = "";
      endPage();
    }
  };
  walk(xml, {
    open(tag, get) {
      if (tag === "mc:Fallback") hidden++;
      if (hidden) return;
      if (tag === "w:t") inText = true;
      else if (tag === "w:tab") line += "\t";
      else if (tag === "w:br" && get("w:type") === "page") {
        turn();
        forced = true;
      } else if (tag === "w:br" || tag === "w:cr") line += "\n";
      else if (tag === "w:lastRenderedPageBreak") {
        rendered = true;
        if (!forced || line.trim() || page.trim()) turn();
        forced = false;
      } else if (tag === "w:pStyle" && !tables) {
        const level = /^(?:heading|titre|berschrift)\s?([1-6])$/i.exec(get("w:val") ?? "")?.[1];
        if (level) prefix = `${"#".repeat(Number(level))} `;
        else if (/^title$/i.test(get("w:val") ?? "")) prefix = "# ";
      } else if (tag === "w:numPr" && !tables) prefix ||= "- ";
      else if (tag === "w:tbl") {
        tables++;
        first = tables === 1;
      } else if (tag === "w:tr" && tables === 1) cells = [];
    },
    close(tag) {
      if (tag === "mc:Fallback") hidden--;
      if (hidden) return;
      if (tag === "w:t") inText = false;
      else if (tag === "w:p") {
        if (tables) line += " ";
        else {
          if (line.trim()) page += `${prefix}${line}\n`;
          line = "";
          prefix = "";
        }
      } else if (tag === "w:tc" && tables === 1) {
        cells.push(cell(line));
        line = "";
      } else if (tag === "w:tr" && tables === 1) {
        if (cells.some(Boolean)) {
          page += `${tableRow(cells)}\n`;
          if (first) page += `${tableRow(cells.map(() => "---"))}\n`;
          first = false;
        }
        if (waiting) endPage();
      } else if (tag === "w:tbl") {
        tables--;
        if (!tables) page += "\n";
      }
    },
    text(value) {
      if (!inText || hidden) return;
      line += value;
      if (value.trim()) forced = false;
    },
  });
  if (line.trim()) page += prefix + line;
  pages.push(page);
  return { pages, rendered };
}

async function readWord(zip: Zip): Promise<DocumentText> {
  const { pages, rendered } = wordPages((await zip.read("word/document.xml")) ?? "");
  const notes = wordPages((await zip.read("word/footnotes.xml")) ?? "")
    .pages.join("\n")
    .trim();
  // Without Word's own page ends a number would be a guess, so the text is cut into parts instead.
  const out: DocumentPage[] = rendered
    ? pages.map((text, i) => ({ page: i + 1, label: `p. ${i + 1}`, text }))
    : splitText(pages.join("\n"), 3000).map((text, i) => ({ page: i + 1, label: `part ${i + 1}`, text }));
  if (notes) out.push({ page: out.length + 1, label: "footnotes", text: notes });
  return { unit: rendered ? "page" : "part", pages: out, scanned: 0, note: "" };
}

async function readSlides(zip: Zip): Promise<DocumentText> {
  const list: string[] = [];
  const links = await relations(zip, "ppt/presentation.xml");
  walk((await zip.read("ppt/presentation.xml")) ?? "", {
    open(tag, get) {
      const slide = tag === "p:sldId" && links.get(get("r:id") ?? "");
      if (slide) list.push(slide.target);
    },
  });
  const text = (xml: string, isNotes = false) => {
    let out = "";
    let line = "";
    let inText = false;
    let row: string[] | null = null;
    let first = false;
    let skip = false;
    walk(xml, {
      open(tag, get) {
        if (tag === "p:sp") skip = false;
        // Notes pages repeat the slide number and date.
        else if (tag === "p:ph" && isNotes) skip = get("type") !== "body";
        else if (tag === "a:t") inText = true;
        else if (tag === "a:br") line += "\n";
        else if (tag === "a:tbl") first = true;
        else if (tag === "a:tr") row = [];
      },
      close(tag) {
        if (tag === "a:t") inText = false;
        else if (tag === "a:p") {
          if (row) line += " ";
          else {
            if (line.trim()) out += `${line}\n`;
            line = "";
          }
        } else if (tag === "a:tc") {
          row?.push(cell(line));
          line = "";
        } else if (tag === "a:tr" && row) {
          out += `${tableRow(row)}\n`;
          if (first) out += `${tableRow(row.map(() => "---"))}\n`;
          first = false;
          row = null;
        }
      },
      text(value) {
        if (inText && !skip) line += value;
      },
    });
    return out.trim();
  };
  const pages: DocumentPage[] = [];
  for (const path of list.slice(0, DOCUMENT_LIMITS.pages)) {
    const body = text((await zip.read(path)) ?? "");
    const notes = [...(await relations(zip, path)).values()].find((r) => r.type.endsWith("/notesSlide"));
    const spoken = notes ? text((await zip.read(notes.target)) ?? "", true) : "";
    const page = pages.length + 1;
    pages.push({ page, label: `slide ${page}`, text: spoken ? `${body}\n\nSpeaker notes: ${spoken}` : body });
  }
  return { unit: "slide", pages, scanned: 0, note: "" };
}

const columnName = (index: number): string =>
  index < 26 ? String.fromCharCode(65 + index) : columnName(Math.floor(index / 26) - 1) + columnName(index % 26);
const columnIndex = (reference: string) =>
  [.../^[A-Z]{1,3}/.exec(reference)![0]].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;

/** Which cell styles show a number as a date. */
function dateStyles(xml: string): boolean[] {
  const custom = new Map<string, boolean>();
  const styles: boolean[] = [];
  let inCells = false;
  walk(xml, {
    open(tag, get) {
      if (tag === "numFmt") {
        const code = (get("formatCode") ?? "").replace(/"[^"]*"|\[[^\]]*\]|\\./g, "");
        custom.set(get("numFmtId") ?? "", /[ymdhs]/i.test(code));
      } else if (tag === "cellXfs") inCells = true;
      else if (tag === "xf" && inCells) {
        const id = get("numFmtId") ?? "0";
        const n = Number(id);
        styles.push(custom.get(id) ?? ((n >= 14 && n <= 22) || (n >= 45 && n <= 47)));
      }
    },
    close(tag) {
      if (tag === "cellXfs") inCells = false;
    },
  });
  return styles;
}

function dateText(serial: number, from1904: boolean): string {
  const days = serial + (from1904 ? 1462 : 0);
  const at = new Date(Math.round((days - 25_569) * 86_400) * 1000);
  if (Number.isNaN(at.getTime())) return String(serial);
  const iso = at.toISOString();
  if (days < 1) return iso.slice(11, 19);
  return serial % 1 ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : iso.slice(0, 10);
}

/** Whole tables stay readable when a block ends, because the first row is repeated in the next. */
const BLOCK = { rows: 60, characters: 2400 };

async function readSheets(zip: Zip): Promise<DocumentText> {
  const links = await relations(zip, "xl/workbook.xml");
  const sheets: { name: string; path: string }[] = [];
  let from1904 = false;
  walk((await zip.read("xl/workbook.xml")) ?? "", {
    open(tag, get) {
      if (tag === "workbookPr") from1904 = /^(1|true)$/.test(get("date1904") ?? "");
      const target = tag === "sheet" && links.get(get("r:id") ?? "")?.target;
      if (target) sheets.push({ name: get("name") ?? `Sheet ${sheets.length + 1}`, path: target });
    },
  });
  const shared: string[] = [];
  let current = "";
  let inText = false;
  let phonetic = false;
  walk((await zip.read("xl/sharedStrings.xml")) ?? "", {
    open(tag) {
      if (tag === "si") current = "";
      else if (tag === "rPh") phonetic = true;
      else if (tag === "t") inText = !phonetic;
    },
    close(tag) {
      if (tag === "si") shared.push(current);
      else if (tag === "rPh") phonetic = false;
      else if (tag === "t") inText = false;
    },
    text(value) {
      if (inText) current += value;
    },
  });
  const isDate = dateStyles((await zip.read("xl/styles.xml")) ?? "");

  const pages: DocumentPage[] = [];
  let characters = 0;
  let cut = false;
  for (const { name, path } of sheets) {
    let block = "";
    let from = 0;
    let to = 0;
    let rows = 0;
    let heading = "";
    let row: string[] = [];
    let rowNumber = 0;
    let type = "";
    let style = 0;
    let column = 0;
    let value = "";
    let reading = false;
    const flush = () => {
      if (!rows) return;
      pages.push({ page: pages.length + 1, label: `${name}, rows ${from} to ${to}`, text: block.trimEnd() });
      characters += block.length;
      block = "";
      rows = 0;
    };
    const xml = (await zip.read(path)) ?? "";
    walk(cut ? "" : xml, {
      open(tag, get) {
        if (tag === "row") {
          row = [];
          rowNumber = Number(get("r")) || rowNumber + 1;
          column = -1;
        } else if (tag === "c") {
          const reference = get("r");
          column = reference && /^[A-Z]/.test(reference) ? columnIndex(reference) : column + 1;
          type = get("t") ?? "n";
          style = Number(get("s") ?? 0);
          value = "";
        } else if (tag === "v" || tag === "t") reading = true;
      },
      close(tag) {
        if (tag === "v" || tag === "t") reading = false;
        else if (tag === "c" && value !== "" && column < 500) {
          while (row.length < column) row.push("");
          row[column] = cell(
            type === "s"
              ? (shared[Number(value)] ?? "")
              : type === "b"
                ? value === "1"
                  ? "TRUE"
                  : "FALSE"
                : type === "n" && isDate[style] && Number.isFinite(Number(value))
                  ? dateText(Number(value), from1904)
                  : value,
          );
        } else if (tag === "row" && row.some(Boolean) && !cut) {
          if (characters > DOCUMENT_LIMITS.characters * 0.9 || pages.length >= DOCUMENT_LIMITS.pages - 1) {
            flush();
            cut = true;
            return;
          }
          const text = `${tableRow([String(rowNumber), ...row])}\n`;
          if (rows && (rows >= BLOCK.rows || block.length + text.length > BLOCK.characters)) flush();
          if (!rows) {
            const wide = Math.max(row.length, heading ? heading.split(/(?<!\\)\|/).length - 3 : 0);
            const columns = Array.from({ length: wide }, (_, i) => columnName(i));
            block = `${tableRow(["", ...columns])}\n${tableRow(["---", ...columns.map(() => "---")])}\n${heading}`;
            from = rowNumber;
          }
          block += text;
          heading ||= text.length < 600 ? text : "";
          to = rowNumber;
          rows++;
        }
      },
      text(part) {
        if (reading) value += part;
      },
    });
    flush();
  }
  const note = cut ? "This workbook is very large. Only the first part of it was read." : "";
  return { unit: "sheet", pages, scanned: 0, note };
}

/** Reads the text of a docx, xlsx or pptx file, with the page, sheet or slide of each part. */
export async function readOffice(type: "docx" | "xlsx" | "pptx", bytes: Uint8Array): Promise<DocumentText> {
  const zip = openZip(bytes);
  const read = { docx: readWord, xlsx: readSheets, pptx: readSlides }[type];
  const result = await read(zip);
  const pages = result.pages.map((page) => ({ ...page, text: cleanText(page.text).trim() }));
  if (!pages.some((page) => page.text)) throw new DocumentError("There is no text in this file.");
  return { ...result, pages };
}
