// The running view's data, as `crumb acp` sends it in `_crumb/running` and
// `_crumb/running_changed` (#650). No VS Code API here, so it can be checked
// on its own.

/** The `agentCapabilities._meta` key `crumb acp` sets for the methods. */
export const CAPABILITY = "com.elixpo.crumb/running";
export const RUNNING = "_crumb/running";
export const CHANGED = "_crumb/running_changed";
export const STOP = "_crumb/stop";
export const OUTPUT = "_crumb/running_output";

export type RunningStatus = "running" | "waiting_for_approval" | "done" | "failed" | "cancelled";
export type RunningKind = "agent" | "command" | "job" | "service";

/** One thing Crumb is running, or ran recently. */
export interface RunningItem {
  /** Stable for the item's lifetime, such as `agent:<session>` or `command:<session>:2`. */
  id: string;
  kind: RunningKind;
  name: string;
  status: RunningStatus;
  /** The current step or the last activity line. */
  activity: string;
  elapsedMs: number;
  tokens?: number;
  /** The session that started it. */
  sessionId?: string;
  /** The tool it waits on the user to approve. */
  approval?: string;
}

export interface RunningSnapshot {
  items: RunningItem[];
  active: number;
}

const STATUSES: readonly string[] = ["running", "waiting_for_approval", "done", "failed", "cancelled"];
const KINDS: readonly string[] = ["agent", "command", "job", "service"];

/** The methods `crumb acp` offers, or `undefined` when it has no running view. */
export function runningMethods(meta: Record<string, unknown> | undefined): Set<string> | undefined {
  const capability = meta?.[CAPABILITY];
  if (!capability || typeof capability !== "object") {
    return undefined;
  }
  const methods = (capability as { methods?: unknown }).methods;
  if (!Array.isArray(methods)) {
    return new Set([RUNNING, STOP]);
  }
  return new Set(methods.filter((method): method is string => typeof method === "string"));
}

/** A snapshot from untrusted JSON: malformed items are dropped. */
export function parseSnapshot(value: unknown): RunningSnapshot {
  const raw = (value as { items?: unknown } | null | undefined)?.items;
  const items = Array.isArray(raw) ? raw.flatMap((entry) => parseItem(entry)) : [];
  return { items, active: items.filter((item) => isActive(item.status)).length };
}

function parseItem(entry: unknown): RunningItem[] {
  if (!entry || typeof entry !== "object") {
    return [];
  }
  const item = entry as Record<string, unknown>;
  if (
    typeof item.id !== "string" ||
    typeof item.name !== "string" ||
    typeof item.status !== "string" ||
    !STATUSES.includes(item.status)
  ) {
    return [];
  }
  return [
    {
      id: item.id,
      kind: (typeof item.kind === "string" && KINDS.includes(item.kind) ? item.kind : "service") as RunningKind,
      name: item.name,
      status: item.status as RunningStatus,
      activity: typeof item.activity === "string" ? item.activity : "",
      elapsedMs: typeof item.elapsedMs === "number" ? item.elapsedMs : 0,
      tokens: typeof item.tokens === "number" ? item.tokens : undefined,
      sessionId: typeof item.sessionId === "string" ? item.sessionId : undefined,
      approval: typeof item.approval === "string" ? item.approval : undefined,
    },
  ];
}

export function isActive(status: RunningStatus): boolean {
  return status === "running" || status === "waiting_for_approval";
}

export function statusLabel(status: RunningStatus): string {
  switch (status) {
    case "running":
      return "running";
    case "waiting_for_approval":
      return "needs approval";
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
  }
}

/** `41s` or `3m 05s`, as the terminal shows it. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return seconds >= 60 ? `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s` : `${seconds}s`;
}

/** `1.2k`, as the terminal shows token counts. */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${Math.floor(tokens / 1_000_000)}.${Math.floor((tokens % 1_000_000) / 100_000)}m`;
  }
  if (tokens >= 1_000) {
    return `${Math.floor(tokens / 1_000)}.${Math.floor((tokens % 1_000) / 100)}k`;
  }
  return String(tokens);
}

/** The line after an item's name in the tree. */
export function describeItem(item: RunningItem): string {
  const parts = [statusLabel(item.status), formatElapsed(item.elapsedMs)];
  if (item.tokens !== undefined) {
    parts.push(`${formatTokens(item.tokens)} tokens`);
  }
  const activity = item.approval ? `approve ${item.approval}` : item.activity;
  if (activity) {
    parts.push(activity);
  }
  return parts.join(" · ");
}

/** What stopping an item does, for the confirmation. */
export function stopEffect(kind: RunningKind): string {
  switch (kind) {
    case "agent":
      return "Only this helper stops; its team carries on.";
    case "command":
      return "Ends the command and everything it started.";
    case "job":
      return "Asks the job's worker to cancel.";
    case "service":
      return "Stops the service.";
  }
}

/** The item's details, for a Crumb that cannot send its output. */
export function itemDetails(item: RunningItem): string {
  const lines = [
    `${item.name} · ${item.kind} · ${statusLabel(item.status)}`,
    `elapsed: ${formatElapsed(item.elapsedMs)}`,
  ];
  if (item.tokens !== undefined) {
    lines.push(`tokens: ${item.tokens}`);
  }
  if (item.sessionId) {
    lines.push(`session: ${item.sessionId}`);
  }
  if (item.approval) {
    lines.push(`waiting for approval: ${item.approval}`);
  }
  if (item.activity) {
    lines.push("", item.activity);
  }
  return lines.join("\n");
}

/** What the user should hear about between two snapshots. */
export interface Transitions {
  /** Items that started waiting for an approval. */
  approvals: RunningItem[];
  /** Items that were running and have now finished, failed or been cancelled. */
  finished: RunningItem[];
}

/** Compares a snapshot with the statuses of the previous one. The first
 * snapshot (no `before`) reports nothing, so opening the view stays quiet. */
export function transitions(before: ReadonlyMap<string, RunningStatus> | undefined, items: RunningItem[]): Transitions {
  const result: Transitions = { approvals: [], finished: [] };
  if (!before) {
    return result;
  }
  for (const item of items) {
    const previous = before.get(item.id);
    if (item.status === "waiting_for_approval" && previous !== "waiting_for_approval") {
      result.approvals.push(item);
    } else if (!isActive(item.status) && previous !== undefined && isActive(previous)) {
      result.finished.push(item);
    }
  }
  return result;
}
