// Puts the PDF library where the browser can load it by itself. Runs after an install and before a build.
import { cpSync, mkdirSync, rmSync } from "node:fs";

const from = "node_modules/pdfjs-dist";
const to = "public/pdfjs";
rmSync(to, { recursive: true, force: true });
mkdirSync(to, { recursive: true });
for (const file of ["pdf.min.mjs", "pdf.worker.min.mjs"]) cpSync(`${from}/legacy/build/${file}`, `${to}/${file}`);
for (const folder of ["cmaps", "standard_fonts", "wasm"])
  cpSync(`${from}/${folder}`, `${to}/${folder}`, { recursive: true });
