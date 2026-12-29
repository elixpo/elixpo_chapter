import { toast } from "sonner";
import { confirm } from "@/components/ui/confirm";
import type { AssetRef } from "@/lib/agent/events";
import { ApiError, api, failure, message } from "@/lib/client";
import { DOCUMENT_LIMITS, DocumentError, type DocumentText, type DocumentType } from "@/lib/documents/shared";
import { sniffDocument } from "@/lib/documents/zip";

type OnStep = (label: string) => void;

/** Saves a file. A document is read here first, and a long one is indexed after. `onStep` says how far it is. */
export async function uploadFile(file: File, projectId?: string, onStep: OnStep = () => {}): Promise<AssetRef> {
  const form = new FormData();
  form.set("file", file);
  if (projectId) form.set("project_id", projectId);
  const text = await readHere(file, onStep);
  if (text) form.set("document", new Blob([JSON.stringify(text)], { type: "application/json" }));
  onStep("Saving");
  const { asset, index } = await api<{ asset: AssetRef; index: boolean }>("/api/assets", { body: form });
  if (index) await indexFile(asset, onStep);
  return asset;
}

const refuse = (text: string) => new ApiError(0, text, "bad_file");

async function readHere(file: File, onStep: OnStep): Promise<DocumentText | null> {
  // Pictures and recordings never start like a document, so only the first bytes of those are looked at.
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  const start = String.fromCharCode(...head);
  if (!start.includes("%PDF-") && !start.startsWith("PK\x03\x04") && !start.startsWith("\xd0\xcf\x11\xe0")) return null;
  if (file.size > DOCUMENT_LIMITS.bytes) throw refuse("This file is over the 10 MB limit.");
  onStep("Opening");
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type: DocumentType | null = sniffDocument(bytes);
    if (!type) throw refuse("This kind of zip file cannot be read. Attach the files inside it.");
    if (type !== "pdf") return await (await import("@/lib/documents/office")).readOffice(type, bytes);
    return await readPdfHere(file.name, bytes, onStep);
  } catch (error) {
    if (error instanceof DocumentError) throw refuse(error.message);
    if (error instanceof ApiError) throw error;
    console.error("Reading a document failed", error);
    throw refuse("This file could not be read. It may be damaged.");
  }
}

async function readPdfHere(name: string, bytes: Uint8Array, onStep: OnStep): Promise<DocumentText> {
  const [{ openPdfHere, pagePicture }, { readPdf }] = await Promise.all([
    import("@/lib/documents/browser"),
    import("@/lib/documents/pdf"),
  ]);
  const pdf = await openPdfHere(bytes);
  try {
    const { pages, scanned, note } = await readPdf(pdf, (page, total) => {
      if (page === 1 || page % 10 === 0 || page === total) onStep(`Reading page ${page} of ${total}`);
    });
    const chosen = scanned.slice(0, DOCUMENT_LIMITS.scanned);
    const notes = [note];
    let read = 0;
    if (chosen.length && (await askToRead(name, chosen.length, scanned.length))) {
      let failed = 0;
      let reason = "";
      const queue = [...chosen];
      // Three at a time. A refusal that will not change, such as no credits left, ends them all.
      await Promise.all(
        Array.from({ length: 3 }, async () => {
          for (let number = queue.shift(); number; number = queue.shift()) {
            try {
              const picture = await pagePicture(pdf, number);
              if (picture) {
                pages[number - 1].text = await readPicture(picture);
                read++;
              }
            } catch (error) {
              failed++;
              reason = message(error);
              if (error instanceof ApiError && error.status === 402) queue.length = 0;
            }
            onStep(`Reading scanned page ${chosen.length - queue.length} of ${chosen.length}`);
          }
        }),
      );
      if (failed) toast.error(`${name}: some scanned pages could not be read. ${reason}`);
    }
    const unread = pages.filter((page) => !page.text).length;
    if (unread) notes.push(`${unread} ${unread === 1 ? "page has" : "pages have"} no text that could be read.`);
    if (unread === pages.length) {
      throw new DocumentError("No text could be read from this PDF. Its pages are pictures or empty.");
    }
    return { unit: "page", pages, scanned: read, note: notes.filter(Boolean).join(" ") };
  } finally {
    void pdf.loadingTask.destroy();
  }
}

const askToRead = (name: string, count: number, all: number) =>
  confirm({
    title: count === 1 ? "Read the scanned page?" : `Read ${count} scanned pages?`,
    text:
      `${all === 1 ? "One page" : `${all} pages`} of “${name}” ${all === 1 ? "is a picture" : "are pictures"} without text. ` +
      `${all > count ? `The first ${count} can be read. ` : ""}This uses about ${count} ${count === 1 ? "credit" : "credits"}. If you cancel, the rest of the file is still attached.`,
    action: count === 1 ? "Read it" : "Read them",
  });

async function readPicture(picture: Blob): Promise<string> {
  const form = new FormData();
  form.set("image", new File([picture], "page.jpg", { type: "image/jpeg" }));
  return (await api<{ text: string }>("/api/documents/read-page", { body: form })).text;
}

async function indexFile(asset: AssetRef, onStep: OnStep) {
  onStep("Indexing");
  try {
    for (let step = 0; step < 200; step++) {
      const response = await fetch(`/api/documents/${asset.id}/index`, { method: "POST" });
      if (!response.ok) throw await failure(response);
      const { done, page, pages } = (await response.json()) as { done: boolean; page: number; pages: number };
      if (done) return;
      onStep(`Indexing page ${page} of ${pages}`);
    }
  } catch (error) {
    // The file is saved and can still be searched by its exact words.
    toast.info(`${asset.name} is attached, but it can only be searched by exact words. ${message(error)}`);
  }
}
