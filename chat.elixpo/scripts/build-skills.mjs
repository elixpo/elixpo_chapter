// Copies the skills folder into src/lib/skills/builtin.json, because a Worker has no files to read.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Each folder's files by path, SKILL.md first. */
export function collect(root = "skills") {
  const read = (folder) =>
    readdirSync(`${root}/${folder}`, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => `${entry.parentPath}/${entry.name}`.slice(`${root}/${folder}/`.length))
      .sort((a, b) => Number(b === "SKILL.md") - Number(a === "SKILL.md") || (a < b ? -1 : 1))
      .map((path) => [path, readFileSync(`${root}/${folder}/${path}`, "utf8")]);
  const folders = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  return Object.fromEntries(folders.map(({ name }) => [name, Object.fromEntries(read(name))]).sort());
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  writeFileSync("src/lib/skills/builtin.json", `${JSON.stringify(collect(), null, 2)}\n`);
}
