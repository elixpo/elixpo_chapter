// The prompt of an inline ask: the user's request, the selection as an
// embedded `resource` with a `#L10-20` line range, and an instruction to
// change only that range. Pure functions, with no `vscode` import, so they
// can be tested on their own.
//
// The selection handling matches `selectionItem` and `contextBlocks` in
// context.ts (#558); keep the two in step.

import { ContentBlock } from "./acpClient";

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
