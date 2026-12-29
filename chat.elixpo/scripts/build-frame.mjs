// Builds what diagrams and React components need inside the sandboxed frame.
// The frame has no network, so each file is put into the page whole.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

mkdirSync("public/frame", { recursive: true });
const version = (name) => JSON.parse(readFileSync(`node_modules/${name}/package.json`, "utf8")).version;
/** Text that would end or change the script element it is placed in. */
const inline = (code) => code.replace(/<\/(script)/gi, "<\\/$1").replaceAll("<!--", "<\\!--");
const note = (names) =>
  `/* ${names.map((name) => `${name} ${version(name)}`).join(", ")}. MIT. Notices: /frame/notices.txt */\n`;

const { outputFiles } = await build({
  entryPoints: ["src/frame/react.tsx"],
  bundle: true,
  minify: true,
  write: false,
  format: "iife",
  target: "es2022",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "none",
  // Escapes characters outside ASCII, so the encoding of the page cannot matter.
  charset: "ascii",
});
writeFileSync("public/frame/react.js", note(["react", "react-dom", "sucrase"]) + inline(outputFiles[0].text));

const mermaid = readFileSync("node_modules/mermaid/dist/mermaid.min.js", "utf8");
writeFileSync("public/frame/mermaid.js", note(["mermaid"]) + inline(mermaid));

/** Every package that ends up in the two files, with the licence text it asks to be shipped with. */
const seen = new Map();
const visit = (name) => {
  const folder = `node_modules/${name}`;
  if (seen.has(name) || !existsSync(folder)) return;
  const { version, license, dependencies = {} } = JSON.parse(readFileSync(`${folder}/package.json`, "utf8"));
  const file = readdirSync(folder).find((entry) => /^(licen[cs]e|copying)/i.test(entry));
  seen.set(name, { version, license, text: file ? readFileSync(`${folder}/${file}`, "utf8").trim() : "" });
  // Types are not part of what is shipped.
  for (const next of Object.keys(dependencies)) if (!next.startsWith("@types/")) visit(next);
};
for (const name of ["react", "react-dom", "mermaid"]) visit(name);
// Only the compiler of sucrase is used, not its command line.
for (const name of ["sucrase", "lines-and-columns", "ts-interface-checker"]) visit(name);
const notices = [...seen]
  .sort(([a], [b]) => (a < b ? -1 : 1))
  .map(([name, { version, license, text }]) => `${name} ${version} (${license})\n\n${text || "No licence file."}`);
writeFileSync("public/frame/notices.txt", `${notices.join(`\n\n${"-".repeat(72)}\n\n`)}\n`);
