import { openPdf, type PdfDocument, type PdfLibrary } from "./pdf";

/**
 * The PDF library is large, so it is a static file that loads only when a PDF is
 * attached or opened. scripts/copy-pdfjs.mjs puts it there. The bundler must not
 * see the import, or it would also end up in the Worker.
 */
const BASE = "/pdfjs/";
let library: Promise<PdfLibrary> | null = null;

async function load(): Promise<PdfLibrary> {
  const address = `${BASE}pdf.min.mjs`;
  const loaded = await import(/* webpackIgnore: true */ /* turbopackIgnore: true */ address);
  loaded.GlobalWorkerOptions.workerSrc = `${BASE}pdf.worker.min.mjs`;
  return loaded;
}

export async function openPdfHere(bytes: Uint8Array): Promise<PdfDocument> {
  library ??= load().catch((error) => {
    library = null;
    throw error;
  });
  return openPdf(await library, bytes, {
    cMapUrl: `${BASE}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${BASE}standard_fonts/`,
    wasmUrl: `${BASE}wasm/`,
  });
}

/** Draws one page. Returns a function that stops the drawing. */
export function drawPage(pdf: PdfDocument, number: number, canvas: HTMLCanvasElement, width: number) {
  let task: { promise: Promise<void>; cancel: () => void } | null = null;
  let stopped = false;
  const done = (async () => {
    const page = await pdf.getPage(number);
    const base = page.getViewport({ scale: 1 });
    // A very tall page would pass the largest canvas a phone allows.
    const viewport = page.getViewport({ scale: Math.min(width / base.width, 4000 / base.height) });
    if (stopped) return;
    canvas.width = Math.round(viewport.width);
    canvas.height = Math.round(viewport.height);
    task = page.render({ canvas, viewport });
    await task.promise;
  })();
  return {
    done,
    stop: () => {
      stopped = true;
      task?.cancel();
    },
  };
}

/** A page as a JPEG for the model to read, or null when the page is blank. */
export async function pagePicture(pdf: PdfDocument, number: number): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  await drawPage(pdf, number, canvas, 1500).done;
  const small = document.createElement("canvas");
  small.width = small.height = 64;
  const context = small.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(canvas, 0, 0, 64, 64);
  const { data } = context.getImageData(0, 0, 64, 64);
  let low = 255;
  let high = 0;
  for (let i = 0; i < data.length; i += 4) {
    low = Math.min(low, data[i + 1]);
    high = Math.max(high, data[i + 1]);
  }
  if (high - low < 6) return null;
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.82));
}
