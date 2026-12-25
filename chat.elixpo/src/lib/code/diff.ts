/** Reads the output of `git diff` for showing. It is untrusted text and is only ever shown as text. */

export interface DiffLine {
  kind: "add" | "remove" | "same" | "hunk";
  /** Line numbers before and after the change. */
  before: number | null;
  after: number | null;
  text: string;
}

export interface DiffFile {
  path: string;
  binary: boolean;
  lines: DiffLine[];
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" };
/** Git puts a name in quotes when it has unusual characters. */
const unquote = (name: string) =>
  name.startsWith('"') ? name.slice(1, -1).replace(/\\(.)/g, (_, c: string) => ESCAPES[c] ?? c) : name;
const pathIn = (value: string) => unquote(value.replace(/\t$/, "")).replace(/^[ab]\//, "");

export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | null = null;
  let before = 0;
  let after = 0;
  // Lines left in the hunk. A removed line may itself look like a header.
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    if (file && (oldLeft > 0 || newLeft > 0)) {
      const text = line.slice(1);
      if (line[0] === "+") {
        file.lines.push({ kind: "add", before: null, after: after++, text });
        newLeft--;
        continue;
      }
      if (line[0] === "-") {
        file.lines.push({ kind: "remove", before: before++, after: null, text });
        oldLeft--;
        continue;
      }
      if (line[0] === " " || line === "") {
        file.lines.push({ kind: "same", before: before++, after: after++, text });
        oldLeft--;
        newLeft--;
        continue;
      }
      if (line[0] === "\\") continue;
    }
    if (line.startsWith("diff --git ")) {
      // Without renames both halves are the same path. The exact one follows for text files.
      const names = line.slice("diff --git ".length);
      file = { path: pathIn(names.slice(0, (names.length - 1) / 2)), binary: false, lines: [] };
      files.push(file);
      oldLeft = 0;
      newLeft = 0;
    } else if (!file) continue;
    else if ((line.startsWith("--- ") || line.startsWith("+++ ")) && !line.endsWith("/dev/null")) {
      file.path = pathIn(line.slice(4));
    } else if (line.startsWith("GIT binary patch") || line.startsWith("Binary files ")) file.binary = true;
    else {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
      if (!hunk) continue;
      before = Number(hunk[1]);
      after = Number(hunk[3]);
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
      file.lines.push({ kind: "hunk", before: null, after: null, text: hunk[5] });
    }
  }
  return files;
}
