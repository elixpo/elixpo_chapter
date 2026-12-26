// The prompt of an inline ask: the user's request, the selection as an
// embedded `resource` with a `#L10-20` line range, and an instruction to
// change only that range. Pure functions, with no `vscode` import, so they
// can be tested on their own.
//
// The selection handling matches `selectionItem` and `contextBlocks` in
// context.ts (#558); keep the two in step.

import * as path from "path";
import { ContentBlock, SessionUpdate } from "./acpClient";

/** Selections above this size are not sent, as in context.ts. */
export const MAX_SELECTION_BYTES = 200 * 1024;
/** The most answer text a notification shows. */
const MAX_NOTIFICATION_CHARS = 400;

/** A 0-based editor position. */
export interface Position {
  line: number;
  character: number;
}

/** 1-based, inclusive line numbers. */
export interface LineSpan {
  startLine: number;
  endLine: number;
}

/** The lines a selection covers. One that ends at the start of a line does not include that line. */
export function selectedLines(start: Position, end: Position): LineSpan {
  const last = end.character === 0 && end.line > start.line ? end.line - 1 : end.line;
  return { startLine: start.line + 1, endLine: last + 1 };
}

/** `10` or `10-20`. */
export function lineLabel(span: LineSpan): string {
  return span.startLine === span.endLine ? `${span.startLine}` : `${span.startLine}-${span.endLine}`;
}

/** The URI fragment of a line range: `L10` or `L10-20`. */
export function lineFragment(span: LineSpan): string {
  return `L${lineLabel(span)}`;
}

/** Files Crumb never sends: environment files, keys and SSH identities. */
export function isSecretPath(filePath: string): boolean {
  const name = (filePath.split(/[\\/]/).pop() ?? "").toLowerCase();
  return name.startsWith(".env") || name.endsWith(".pem") || name.endsWith(".key") || name.startsWith("id_");
}

export interface InlineRequest {
  /** What the user typed. */
  question: string;
  /** The file's URI, with no fragment. */
  uri: string;
  /** The path shown to the agent, such as `src/main.rs`. */
  displayPath: string;
  span: LineSpan;
  /** The selected text, taken when the ask started. */
  text: string;
}

/** The instruction that keeps the agent to the selected range. */
export function rangeInstruction(displayPath: string, span: LineSpan): string {
  const lines = span.startLine === span.endLine ? `line ${span.startLine}` : `lines ${span.startLine}-${span.endLine}`;
  return (
    `This request is about ${lines} of ${displayPath}, attached above. ` +
    "If it asks for a change, edit only that range with one file edit and leave the rest of the file as it is. " +
    "Do not edit any other file: edits to other files are rejected. " +
    "If it is a question, answer it briefly and do not edit any file."
  );
}

/** The `session/prompt` content of an inline ask. */
export function inlinePrompt(request: InlineRequest): ContentBlock[] {
  return [
    { type: "text", text: request.question },
    { type: "resource", resource: { uri: `${request.uri}#${lineFragment(request.span)}`, text: request.text } },
    { type: "text", text: rangeInstruction(request.displayPath, request.span) },
  ];
}

/** Answer text short enough for a notification. */
export function notificationText(answer: string): string {
  const flat = answer.replace(/\s+/g, " ").trim();
  return flat.length > MAX_NOTIFICATION_CHARS ? `${flat.slice(0, MAX_NOTIFICATION_CHARS - 1)}…` : flat;
}

/** Crumb's own file-editing tools. */
const EDIT_TOOLS = new Set(["write_file", "edit_file"]);

/**
 * The files a permission request would edit: its diffs, its locations and
 * the `path` of an edit tool's input. Empty for requests that are not
 * edits, such as a shell command.
 */
export function editedPaths(call: SessionUpdate): string[] {
  const blocks = Array.isArray(call.content) ? call.content : [];
  const diffs = blocks.flatMap((block) => (block.type === "diff" && typeof block.path === "string" ? [block.path] : []));
  const isEdit = diffs.length > 0 || call.kind === "edit" || EDIT_TOOLS.has(call.title ?? "");
  if (!isEdit) {
    return [];
  }
  const paths = [...diffs, ...(call.locations ?? []).map((location) => location.path)];
  const named = (call.rawInput as { path?: unknown } | undefined)?.path;
  if (typeof named === "string") {
    paths.push(named);
  }
  return paths.filter((candidate) => typeof candidate === "string" && candidate.length > 0);
}

/**
 * The paths in `edited` that are not the file `selected`, each once, as
 * given. Relative paths are resolved against `base` (the workspace folder).
 * Paths compare case-insensitively where the file system usually is.
 */
export function filesOutside(
  selected: string,
  edited: readonly string[],
  base: string | undefined,
  ignoreCase = process.platform === "win32" || process.platform === "darwin",
): string[] {
  const key = (candidate: string): string => {
    const resolved = path.resolve(base ?? path.dirname(selected), candidate);
    return ignoreCase ? resolved.toLowerCase() : resolved;
  };
  const target = key(selected);
  const seen = new Set<string>();
  const outside: string[] = [];
  for (const candidate of edited) {
    const resolved = key(candidate);
    if (resolved !== target && !seen.has(resolved)) {
      seen.add(resolved);
      outside.push(candidate);
    }
  }
  return outside;
}

/** The note shown when edits to other files were rejected. */
export function untouchedNote(files: readonly string[], selected: string): string {
  return files.length ? `Left untouched (an inline ask only edits ${selected}): ${files.join(", ")}.` : "";
}
