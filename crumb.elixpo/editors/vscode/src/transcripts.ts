// What the chat showed, kept on this machine so a reopened session looks the same.
import * as fs from "fs/promises";
import * as path from "path";

const MAX_SESSIONS = 50;
const MAX_MESSAGES = 2_000;
const TOKEN = /\b(?:(?:sk|pk|rk)[-_]|gh[pousr]_|github_pat_|xox[abprs]-|hf_|AKIA)[A-Za-z0-9_-]{12,}|(?<=Bearer )[A-Za-z0-9._~+/-]{12,}/g;

export interface Saved {
  type: string;
  id?: unknown;
  kind?: string;
  text?: string;
  status?: string;
  title?: string;
  output?: string;
  /** How many lines the whole output had, when only a preview is kept. */
  lines?: number;
  diffs?: unknown[];
  attachments?: { label: string; preview?: string }[];
}

export interface Transcript {
  sent: [number, string][];
  messages: Saved[];
}

const PREVIEW_LINES = 6;
const PREVIEW_BYTES = 4 * 1024;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/**
 * A tool's output as kept on disk: its first and last lines (at most 4 KB),
 * private keys taken out, and the whole output's line count. Tokens are
 * redacted when the file is written.
 */
export function outputPreview(output: string): { output: string; lines: number } {
  const lines = output.replace(/\n$/, "").split("\n");
  const clean = (text: string) => text.replace(PRIVATE_KEY, "[private key redacted]");
  let kept =
    lines.length > PREVIEW_LINES * 2 + 1
      ? [
          ...lines.slice(0, PREVIEW_LINES),
          `… ${lines.length - PREVIEW_LINES * 2} more lines …`,
          ...lines.slice(-PREVIEW_LINES),
        ].join("\n")
      : lines.join("\n");
  kept = clean(kept);
  if (kept.length > PREVIEW_BYTES) {
    kept = kept.slice(0, PREVIEW_BYTES) + "…";
  }
  return { output: kept, lines: output.trim() ? lines.length : 0 };
}

/** Keeps a short preview of tool output, drops diffs and pictures, and joins streamed pieces. */
export function slim(messages: readonly Saved[]): Saved[] {
  const kept: Saved[] = [];
  for (const message of messages) {
    const { output, diffs: _diffs, ...rest } = message;
    const copy: Saved = rest;
    if (typeof output === "string") {
      const preview = outputPreview(output);
      copy.output = preview.output;
      copy.lines = preview.lines;
    }
    if (copy.attachments) {
      copy.attachments = copy.attachments.map(({ label }) => ({ label }));
    }
    const last = kept[kept.length - 1];
    if (copy.type === "chunk" && last?.type === "chunk" && last.kind === copy.kind && last.id === copy.id) {
      last.text = (last.text ?? "") + (copy.text ?? "");
    } else {
      kept.push(copy);
    }
  }
  return kept.slice(-MAX_MESSAGES);
}

/** Session ids name files, so nothing that could leave the folder is taken. */
function file(folder: string, sessionId: string): string | undefined {
  return /^[A-Za-z0-9_-]+$/.test(sessionId) ? path.join(folder, `${sessionId}.json`) : undefined;
}

export async function saveTranscript(folder: string, sessionId: string, transcript: Transcript): Promise<void> {
  const target = file(folder, sessionId);
  if (!target) {
    return;
  }
  const text = JSON.stringify({ sent: transcript.sent, messages: slim(transcript.messages) });
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.writeFile(target, text.replace(TOKEN, "[redacted]"), { mode: 0o600 });
  const names = (await fs.readdir(folder)).filter((name) => name.endsWith(".json"));
  if (names.length > MAX_SESSIONS) {
    const aged = await Promise.all(
      names.map(async (name) => ({ name, at: (await fs.stat(path.join(folder, name))).mtimeMs })),
    );
    aged.sort((a, b) => b.at - a.at);
    await Promise.all(aged.slice(MAX_SESSIONS).map(({ name }) => fs.rm(path.join(folder, name), { force: true })));
  }
}

export async function loadTranscript(folder: string, sessionId: string): Promise<Transcript | undefined> {
  const target = file(folder, sessionId);
  if (!target) {
    return undefined;
  }
  try {
    const saved = JSON.parse(await fs.readFile(target, "utf8")) as Transcript;
    return Array.isArray(saved.sent) && Array.isArray(saved.messages) ? saved : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the agent's replay is the end of what was saved; a session continued elsewhere is not. */
export function stillCurrent(saved: Transcript, replayed: readonly string[]): boolean {
  if (!replayed.length) {
    return !saved.sent.length;
  }
  const tail = saved.sent.slice(-replayed.length);
  return tail.length === replayed.length && tail.every(([, text], index) => text.trim() === replayed[index].trim());
}

/** Ratings stay in `~/.crumb/feedback.jsonl`, without any message text. */
export async function saveFeedback(home: string, entry: object): Promise<void> {
  const folder = path.join(home, ".crumb");
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  await fs.appendFile(path.join(folder, "feedback.jsonl"), JSON.stringify(entry) + "\n", { mode: 0o600 });
}

const GO_AHEAD = /^(should i |shall i |want me to |do you want me to |would you like me to |can i |may i |should we |shall we |proceed|ready to |go ahead)/;

async function testCommand(root: string): Promise<string | undefined> {
  const read = (name: string) => fs.readFile(path.join(root, name), "utf8").catch(() => undefined);
  if ((await read("Cargo.toml")) !== undefined) {
    return "cargo test";
  }
  if ((await read("go.mod")) !== undefined) {
    return "go test ./...";
  }
  try {
    if ((JSON.parse((await read("package.json")) ?? "{}") as { scripts?: { test?: string } }).scripts?.test) {
      return "npm test";
    }
  } catch {
    // An unreadable manifest suggests nothing.
  }
  if ((await read("pyproject.toml")) !== undefined || (await read("pytest.ini")) !== undefined) {
    return "pytest";
  }
  return undefined;
}

/** A likely next message for the turn just shown, from local rules only, as in the terminal. */
export async function suggestNext(turn: readonly Saved[], root: string): Promise<string | undefined> {
  const answer = turn
    .filter((message) => message.type === "chunk" && message.kind === "message")
    .map((message) => message.text ?? "")
    .join("");
  const last = answer
    .split(/[\n.!]/)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
    .pop();
  const asked = last?.replace(/[*_`]/g, "").replace(/^[^A-Za-z0-9]+/, "").toLowerCase();
  // An emoji after the question mark does not end the question.
  if (asked && /\?[^A-Za-z0-9]*$/.test(asked) && GO_AHEAD.test(asked)) {
    return "yes, go ahead";
  }
  const tools = turn.filter((message) => message.type === "tool");
  if (tools.filter((tool) => tool.status).pop()?.status === "failed") {
    return "why did that fail?";
  }
  if (tools.some((tool) => tool.diffs?.length)) {
    const command = await testCommand(root);
    return command && `run ${command}`;
  }
  return undefined;
}
