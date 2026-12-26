import type * as PdfJs from "pdfjs-dist";
import { cleanText, DOCUMENT_LIMITS, DocumentError, type DocumentPage } from "./shared";

export type PdfDocument = PdfJs.PDFDocumentProxy;
export type PdfLibrary = Pick<typeof PdfJs, "getDocument">;

export async function openPdf(
  library: PdfLibrary,
  bytes: Uint8Array,
  options: Partial<Parameters<typeof PdfJs.getDocument>[0] & object> = {},
): Promise<PdfDocument> {
  try {
    // The library takes the bytes away from the caller, so it gets a copy.
    return await library.getDocument({ ...options, data: bytes.slice() }).promise;
  } catch (error) {
    const name = (error as Error)?.name;
    if (name === "PasswordException") {
      throw new DocumentError("This PDF has a password. Save a copy without one and attach that.");
    }
    if (name === "InvalidPDFException" || name === "FormatError") {
      throw new DocumentError("This PDF is damaged and cannot be opened.");
    }
    throw error;
  }
}

/** Fewer characters than this on a page means its words are in a picture. */
const SCANNED = 16;

/** Reads the text of every page. `scanned` lists the pages that have none. */
export async function readPdf(
  pdf: PdfDocument,
  onPage: (page: number, pages: number) => void = () => {},
): Promise<{ pages: DocumentPage[]; scanned: number[]; note: string }> {
  const total = Math.min(pdf.numPages, DOCUMENT_LIMITS.pages);
  const pages: DocumentPage[] = [];
  const scanned: number[] = [];
  let characters = 0;
  for (let number = 1; number <= total; number++) {
    onPage(number, total);
    let text = "";
    try {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();
      for (const item of content.items) if ("str" in item) text += item.str + (item.hasEOL ? "\n" : "");
      page.cleanup();
    } catch {
      // One broken page does not spoil the rest. It is treated like a page without text.
    }
    text = cleanText(text).trim();
    characters += text.length;
    if (characters > DOCUMENT_LIMITS.characters) break;
    if (text.replace(/\s/g, "").length < SCANNED) scanned.push(number);
    pages.push({ page: number, label: `p. ${number}`, text });
  }
  const note = pages.length < pdf.numPages ? `Only the first ${pages.length} of ${pdf.numPages} pages were read.` : "";
  return { pages, scanned, note };
}
