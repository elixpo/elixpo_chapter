import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parsePatch } from "@/lib/code/diff";

test("a real patch from Git is read line by line", () => {
  const folder = mkdtempSync(join(tmpdir(), "diff-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", folder, "-c", "user.name=a", "-c", "user.email=a@example.com", ...args], {
      encoding: "utf8",
    });
  try {
    const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
    git("init", "-q");
    mkdirSync(join(folder, "a b"));
    writeFileSync(join(folder, "a b/long.txt"), `${lines.join("\n")}\n`);
    writeFileSync(join(folder, "query.sql"), "-- old\nselect 1;");
    writeFileSync(join(folder, "gone.txt"), "bye\n");
    writeFileSync(join(folder, "run.sh"), "echo\n");
    git("add", "-A");
    git("commit", "-qm", "one");
    lines[1] = "changed";
    lines.splice(25, 1);
    writeFileSync(join(folder, "a b/long.txt"), `${lines.join("\n")}\n`);
    // The removed line shows as "--- old" and the added one as "+++ new".
    writeFileSync(join(folder, "query.sql"), "++ new\nselect 1;");
    rmSync(join(folder, "gone.txt"));
    chmodSync(join(folder, "run.sh"), 0o755);
    writeFileSync(join(folder, 'say "hi"\tü.txt'), "<b>\n");
    writeFileSync(join(folder, "pic.png"), Buffer.from([0, 1, 2, 0, 255]));
    git("add", "-A");
    const files = parsePatch(git("-c", "core.quotePath=off", "diff", "--cached", "--no-renames", "--binary"));
    const byPath = new Map(files.map((file) => [file.path, file]));
    expect([...byPath.keys()].sort()).toEqual(
      ["a b/long.txt", "gone.txt", "pic.png", "query.sql", "run.sh", 'say "hi"\tü.txt'].sort(),
    );

    const long = byPath.get("a b/long.txt")!.lines;
    expect(long.filter((line) => line.kind === "hunk")).toHaveLength(2);
    expect(long).toContainEqual({ kind: "remove", before: 2, after: null, text: "line 2" });
    expect(long).toContainEqual({ kind: "add", before: null, after: 2, text: "changed" });
    expect(long).toContainEqual({ kind: "remove", before: 26, after: null, text: "line 26" });
    expect(long).toContainEqual({ kind: "same", before: 27, after: 26, text: "line 27" });

    expect(byPath.get("query.sql")!.lines.slice(1)).toEqual([
      { kind: "remove", before: 1, after: null, text: "-- old" },
      { kind: "add", before: null, after: 1, text: "++ new" },
      { kind: "same", before: 2, after: 2, text: "select 1;" },
    ]);
    expect(byPath.get("gone.txt")!.lines.slice(1)).toEqual([{ kind: "remove", before: 1, after: null, text: "bye" }]);
    expect(byPath.get("pic.png")).toMatchObject({ binary: true, lines: [] });
    expect(byPath.get("run.sh")!.lines).toEqual([]);
    expect(byPath.get('say "hi"\tü.txt')!.lines.at(-1)?.text).toBe("<b>");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("text that is not a patch gives nothing", () => {
  expect(parsePatch("")).toEqual([]);
  expect(parsePatch("@@ -1 +1 @@\n-a\n+b")).toEqual([]);
});
