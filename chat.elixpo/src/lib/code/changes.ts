import { type Machine, readFile, run, SandboxError, textOf } from "@/lib/sandbox/client";
import { HttpError } from "@/lib/server/http";
import { redact } from "./crumb-events";
import type { PushedFile } from "./github";
import * as scripts from "./scripts";
import type { ChangedFile } from "./sessions";

export const MAX_PATCH = 900_000;
const MAX_LISTED = 1000;
const MAX_PUSHED = { files: 300, bytes: 10 * 1024 * 1024 };
const COMMAND = { timeoutMs: 60_000 };

const isSha = (value: string) => /^[0-9a-f]{40}$/.test(value);

async function output(machine: Machine, command: string, maxOutput?: number): Promise<Uint8Array<ArrayBuffer>> {
  const ran = await run(machine, command, { ...COMMAND, maxOutput });
  if (ran.exitCode !== 0) {
    console.error("A sandbox command failed", ran.exitCode, redact(ran.stderr).slice(0, 300));
    throw new SandboxError(0);
  }
  return ran.stdout;
}

interface RawChange {
  path: string;
  status: string;
  mode: string;
  blob: string;
}

/** `git diff --raw -z`: ":oldmode newmode oldblob newblob status", then the path. */
export function parseRaw(text: string): RawChange[] {
  const fields = text.split("\0");
  const out: RawChange[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, mode, , blob, status] = fields[i].split(" ");
    if (mode && blob && status) out.push({ path: fields[i + 1], status, mode, blob });
  }
  return out;
}

export function parseNumbers(text: string): Map<string, [number | null, number | null]> {
  const out = new Map<string, [number | null, number | null]>();
  for (const line of text.split("\0")) {
    const [added, removed, ...path] = line.split("\t");
    // Git prints a dash for a file that is not text.
    if (path.length)
      out.set(path.join("\t"), [added === "-" ? null : Number(added), removed === "-" ? null : Number(removed)]);
  }
  return out;
}

export interface Changes {
  tree: string;
  files: ChangedFile[];
  patch: string;
  cut: boolean;
}

/** What differs from the starting point now. */
export async function readChanges(machine: Machine, base: string): Promise<Changes> {
  const tree = textOf(await output(machine, scripts.snapshot(base))).trim();
  if (!isSha(tree)) throw new SandboxError(0);
  const [raw, numbers, patch] = await Promise.all([
    output(machine, scripts.changedFiles(base, tree)),
    output(machine, scripts.changedLines(base, tree)),
    output(machine, scripts.patch(base, tree, MAX_PATCH), MAX_PATCH + 1),
  ]);
  const lines = parseNumbers(textOf(numbers));
  const files = parseRaw(textOf(raw))
    .slice(0, MAX_LISTED)
    .map(({ path, status }): ChangedFile => {
      const [added, removed] = lines.get(path) ?? [null, null];
      return {
        path: path.slice(0, 500),
        status: status === "A" ? "added" : status === "D" ? "deleted" : "changed",
        added,
        removed,
      };
    });
  return { tree, files, patch: textOf(patch.subarray(0, MAX_PATCH)), cut: patch.length > MAX_PATCH };
}

/** The changed files with their contents, read from the tree of the last finished turn. */
export async function readFiles(machine: Machine, base: string, tree: string): Promise<PushedFile[]> {
  if (!isSha(base) || !isSha(tree)) throw new SandboxError(0);
  const changes = parseRaw(textOf(await output(machine, scripts.changedFiles(base, tree))));
  if (changes.length > MAX_PUSHED.files) {
    throw new HttpError(
      413,
      `There are ${changes.length} changed files, and a pull request from here can have ${MAX_PUSHED.files}. Download the patch instead.`,
      "too_large",
    );
  }
  if (changes.some((change) => change.mode === "160000")) {
    throw new HttpError(400, "A repository inside this one was changed. Download the patch instead.", "submodule");
  }
  const kept = changes.filter((change) => change.status !== "D");
  const ids = [...new Set(kept.map((change) => change.blob))].filter(isSha);
  const blobs = new Map<string, Uint8Array>();
  if (ids.length) {
    const room = MAX_PUSHED.bytes + ids.length * 80;
    const bytes = await output(machine, scripts.contents(ids), room + 1);
    if (bytes.length > room) {
      throw new HttpError(413, "The changed files are over 10 MB. Download the patch instead.", "too_large");
    }
    for (let at = 0; at < bytes.length; ) {
      const end = bytes.indexOf(10, at);
      const [id, kind, size] = textOf(bytes.subarray(at, end)).split(" ");
      if (end === -1 || kind !== "blob" || !Number.isInteger(Number(size))) throw new SandboxError(0);
      blobs.set(id, bytes.slice(end + 1, end + 1 + Number(size)));
      at = end + 1 + Number(size) + 1;
    }
  }
  return changes.map((change) => {
    if (change.status === "D") return { path: change.path, mode: "100644", contents: null };
    const contents = blobs.get(change.blob);
    if (!contents) throw new SandboxError(0);
    return { path: change.path, mode: change.mode, contents };
  });
}

/** The whole project as a zip file. */
export async function readArchive(machine: Machine, tree: string): Promise<Uint8Array<ArrayBuffer>> {
  if (!isSha(tree)) throw new SandboxError(0);
  await output(machine, scripts.archive(tree));
  return readFile(machine, scripts.ARCHIVE, 60 * 1024 * 1024);
}
