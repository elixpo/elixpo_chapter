import { type AgentEvent, applyEvent, type Part } from "@/lib/agent/events";

/**
 * Turns what `crumb exec --stream-json` writes into this app's events. Crumb and
 * everything it ran sit in a sandbox, so each line is untrusted: unknown ones are
 * skipped, text is cut to size and anything that looks like a key is taken out.
 *
 * The result depends only on the bytes read so far, so reading can stop at any
 * byte and go on elsewhere without losing or repeating an event.
 */

export interface Outcome {
  /** Crumb's own session, to go on with later. */
  session?: string;
  /** "stop" when it was done, "limit" when it ran out of steps. */
  reason?: string;
  failed?: string;
  exit?: number;
  /** A code for the page, such as out_of_credits. */
  code?: string;
  /** The files as they were at the end, as a tree in the sandbox's repository. */
  tree?: string;
}

export interface Progress {
  parts: Part[];
  /** Bytes of the event file that are in `parts`. */
  readTo: number;
  outcome: Outcome;
}

const MAX_LINE = 400_000;
const MAX_PARTS = 1200;
const MAX_TEXT = 500_000;

export const redact = (value: string) =>
  value.replace(/\b(crumb_[\w-]{16,}|github_pat_\w{16,}|gh[a-z]_\w{16,}|sk[-_][\w-]{16,})/g, "[key removed]");

const clean = (value: unknown, max: number): string =>
  typeof value === "string"
    ? redact(
        value
          // biome-ignore lint/suspicious/noControlCharactersInRegex: colour codes and control characters are removed
          .replace(/\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f]/g, ""),
      ).slice(0, max)
    : "";

const nameOf = (value: unknown) => clean(value, 60).replace(/\W+/g, "_") || "tool";
const isId = (value: unknown): value is string => typeof value === "string" && /^[\w.-]{1,100}$/.test(value);

const sizeOf = (parts: Part[]) =>
  parts.reduce((sum, part) => sum + ("text" in part ? part.text.length : part.type === "tool" ? 200 : 0), 0);

/** The events of one line of the file, given what came before it. */
function translate(raw: any, at: number, parts: Part[], outcome: Outcome): AgentEvent[] {
  const tools = parts.filter((part) => part.type === "tool");
  switch (raw?.type) {
    case "text":
    case "reasoning": {
      const text = clean(raw.text, 100_000);
      return text ? [{ type: raw.type, text }] : [];
    }
    case "text_revised":
      return [{ type: "text_revised" }];
    case "text_corrected":
      return [{ type: "text_corrected", text: clean(raw.text, 100_000) }];
    case "tool_started":
      return [{ type: "tool_started", id: `t${at}`, name: nameOf(raw.name), detail: clean(raw.detail, 400) }];
    case "tool_finished": {
      // Crumb gives no ids. The one that has run longest under this name is the one that ended.
      const tool = tools.find((part) => part.state === "running" && part.name === nameOf(raw.name));
      return tool ? [{ type: "tool_finished", id: tool.id, name: tool.name, success: raw.success === true }] : [];
    }
    case "file_changed": {
      const tool = tools.findLast((part) => part.state === "done");
      const path = clean(raw.path, 300);
      if (!tool || !path) return [];
      const line = `${path}  +${Number(raw.additions) || 0} -${Number(raw.deletions) || 0}`;
      return [{ type: "tool_output", id: tool.id, output: tool.output ? `${tool.output}\n${line}` : line }];
    }
    case "completed":
      outcome.reason = clean(raw.reason, 40);
      return [];
    case "failed":
      outcome.failed = clean(raw.reason, 300) || "Crumb stopped with an error.";
      return [];
    case "result":
      if (isId(raw.session_id)) outcome.session = raw.session_id;
      return [];
    default:
      return [];
  }
}

/** Reads the bytes that follow `from.readTo`. A line without its end is left for the next time. */
export function readEvents(from: Progress, bytes: Uint8Array): { progress: Progress; events: AgentEvent[] } {
  let { parts, readTo } = from;
  const outcome = { ...from.outcome };
  const events: AgentEvent[] = [];
  let room = MAX_TEXT - sizeOf(parts);
  let start = 0;
  while (start < bytes.length) {
    const end = bytes.indexOf(10, start);
    if (end === -1) {
      // Too long to be an event. What is left of it will not parse and is skipped too.
      if (bytes.length - start > MAX_LINE) readTo += bytes.length - start;
      break;
    }
    let raw: unknown = null;
    if (end - start <= MAX_LINE) {
      try {
        raw = JSON.parse(new TextDecoder().decode(bytes.subarray(start, end)));
      } catch {
        // Something other than Crumb wrote it.
      }
    }
    for (const event of translate(raw, readTo, parts, outcome)) {
      const adds = event.type === "tool_started" || "text" in event;
      if (adds && (room <= 0 || parts.length >= MAX_PARTS)) continue;
      parts = applyEvent(parts, event);
      room = event.type === "text" || event.type === "reasoning" ? room - event.text.length : MAX_TEXT - sizeOf(parts);
      events.push(event);
    }
    readTo += end + 1 - start;
    start = end + 1;
  }
  return { progress: { parts, readTo, outcome }, events };
}

/** Takes out keys that arrived in pieces, and closes steps that never ended. */
export const settleParts = (parts: Part[]): Part[] =>
  parts.map((part) =>
    part.type === "text" || part.type === "reasoning"
      ? { ...part, text: redact(part.text) }
      : part.type === "tool" && part.state === "running"
        ? { ...part, state: "failed", note: "Stopped" }
        : part,
  );
