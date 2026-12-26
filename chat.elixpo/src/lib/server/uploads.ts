import { DOCUMENT_LIMITS, DOCUMENT_TYPES, DocumentError } from "@/lib/documents/shared";
import { sniffDocument } from "@/lib/documents/zip";
import { HttpError } from "./http";

const MB = 1024 * 1024;
const LIMITS = { image: 10 * MB, audio: 25 * MB, text: MB };
const TEXT_EXTENSIONS =
  /\.(txt|md|mdx|csv|tsv|json|jsonl|ya?ml|toml|xml|html?|css|scss|js|mjs|cjs|jsx|ts|tsx|py|rs|go|java|kt|swift|c|h|cc|cpp|hpp|cs|rb|php|sh|sql|r|lua|tex|log|ini|conf)$/i;

export interface CheckedUpload {
  mime: string;
  textContent: string | null;
}

/** Accepts only what a model can use. The type comes from the contents, not the label. */
export function checkUpload(name: string, declared: string, bytes: Uint8Array): CheckedUpload {
  if (!bytes.length) throw new HttpError(400, "That file is empty.", "bad_file");
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  const image =
    bytes[0] === 0xff && bytes[1] === 0xd8
      ? "image/jpeg"
      : head.startsWith("\x89PNG")
        ? "image/png"
        : head.startsWith("GIF8")
          ? "image/gif"
          : head.startsWith("RIFF") && head.slice(8) === "WEBP"
            ? "image/webp"
            : null;
  if (image) return { mime: image, textContent: limit(bytes, LIMITS.image, null) };

  let type: ReturnType<typeof sniffDocument>;
  try {
    type = sniffDocument(bytes);
  } catch (error) {
    throw error instanceof DocumentError ? new HttpError(415, error.message, "bad_file") : error;
  }
  if (type) return { mime: DOCUMENT_TYPES[type], textContent: limit(bytes, DOCUMENT_LIMITS.bytes, null) };

  const base = declared.split(";")[0].toLowerCase();
  const audio =
    head.startsWith("ID3") ||
    (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) ||
    (head.startsWith("RIFF") && head.slice(8) === "WAVE") ||
    head.startsWith("OggS") ||
    head.startsWith("\x1aE\xdf\xa3") ||
    head.slice(4, 8) === "ftyp";
  if (audio && base.startsWith("audio/")) {
    return { mime: base, textContent: limit(bytes, LIMITS.audio, null) };
  }

  if (base.startsWith("text/") || base === "application/json" || TEXT_EXTENSIONS.test(name)) {
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new HttpError(415, "That file is not readable as text.", "bad_file");
    }
    // Stored as plain text whatever it claims to be, so it can never run as a page.
    return { mime: "text/plain", textContent: limit(bytes, LIMITS.text, content) };
  }
  throw new HttpError(
    415,
    "Attach a PDF, a Word, Excel or PowerPoint file, an image, a recording, or a text or code file.",
    "bad_file",
  );
}

function limit<T>(bytes: Uint8Array, max: number, value: T): T {
  if (bytes.length > max) {
    throw new HttpError(413, `That file is over the ${Math.round(max / MB)} MB limit.`, "too_large");
  }
  return value;
}
