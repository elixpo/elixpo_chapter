import { DOCUMENT_TYPES, DocumentError, type DocumentType } from "./shared";

/** Office files are small once opened. Anything larger is a mistake or a trap. */
const MAX_UNPACKED = 60 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const DAMAGED = "This file is damaged and cannot be opened.";
const TOO_LARGE = "This file unpacks to far more than it should, so it was not opened.";

interface Entry {
  method: number;
  packed: number;
  unpacked: number;
  offset: number;
}

/** Reads the list of files at the end of a zip. Nothing is unpacked. */
function listZip(bytes: Uint8Array): Map<string, Entry> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = bytes.length - 22;
  const stop = Math.max(0, end - 65_535);
  while (end >= stop && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < stop) throw new DocumentError(DAMAGED);
  const count = view.getUint16(end + 10, true);
  if (count > MAX_ENTRIES) throw new DocumentError(TOO_LARGE);
  let at = view.getUint32(end + 16, true);
  const names = new TextDecoder();
  const entries = new Map<string, Entry>();
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw new DocumentError(DAMAGED);
    const nameLength = view.getUint16(at + 28, true);
    entries.set(names.decode(bytes.subarray(at + 46, at + 46 + nameLength)), {
      method: view.getUint16(at + 10, true),
      packed: view.getUint32(at + 20, true),
      unpacked: view.getUint32(at + 24, true),
      offset: view.getUint32(at + 42, true),
    });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return entries;
}

/**
 * Opens a zip for reading single text files from it. Everything read from one
 * zip counts towards one limit, whatever sizes the zip claims.
 */
export function openZip(bytes: Uint8Array) {
  const entries = listZip(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let left = MAX_UNPACKED;

  const read = async (name: string): Promise<string | null> => {
    const entry = entries.get(name.replace(/^\//, ""));
    if (!entry) return null;
    if (entry.unpacked > left) throw new DocumentError(TOO_LARGE);
    if (entry.offset + 30 > bytes.length || view.getUint32(entry.offset, true) !== 0x04034b50) {
      throw new DocumentError(DAMAGED);
    }
    const start = entry.offset + 30 + view.getUint16(entry.offset + 26, true) + view.getUint16(entry.offset + 28, true);
    const packed = bytes.slice(start, start + entry.packed);
    if (entry.method !== 0 && entry.method !== 8) throw new DocumentError(DAMAGED);
    const body = new Blob([packed]).stream();
    const reader = (entry.method === 8 ? body.pipeThrough(new DecompressionStream("deflate-raw")) : body).getReader();
    const decoder = new TextDecoder();
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return out + decoder.decode();
        left -= value.byteLength;
        if (left < 0) throw new DocumentError(TOO_LARGE);
        out += decoder.decode(value, { stream: true });
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error instanceof DocumentError ? error : new DocumentError(DAMAGED);
    }
  };
  return { names: [...entries.keys()], read };
}
export type Zip = ReturnType<typeof openZip>;

/** Decides the type from the contents. Null means the file is not a document at all. */
export function sniffDocument(bytes: Uint8Array): DocumentType | null {
  const head = String.fromCharCode(...bytes.subarray(0, 1024));
  if (head.includes("%PDF-")) return "pdf";
  if (head.startsWith("\xd0\xcf\x11\xe0")) {
    throw new DocumentError(
      "This Office file has a password or is in the old format. Save it without a password as docx, xlsx or pptx.",
    );
  }
  if (!head.startsWith("PK\x03\x04")) return null;
  const entries = listZip(bytes);
  const type = entries.has("word/document.xml")
    ? "docx"
    : entries.has("xl/workbook.xml")
      ? "xlsx"
      : entries.has("ppt/presentation.xml")
        ? "pptx"
        : null;
  if (!type) return null;
  let total = 0;
  for (const [name, entry] of entries) if (/\.(xml|rels)$/.test(name)) total += entry.unpacked;
  if (total > MAX_UNPACKED * 4) throw new DocumentError(TOO_LARGE);
  return type;
}

export const mimeOf = (type: DocumentType) => DOCUMENT_TYPES[type];
