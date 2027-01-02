// The running view's data, as `crumb acp` sends it in `_crumb/running` and
// `_crumb/running_changed` (#650). No VS Code API here, so it can be checked
// on its own.

/** The `agentCapabilities._meta` key `crumb acp` sets for the methods. */
export const CAPABILITY = "com.elixpo.crumb/running";
export const RUNNING = "_crumb/running";
export const CHANGED = "_crumb/running_changed";
export const STOP = "_crumb/stop";
export const OUTPUT = "_crumb/running_output";
/** Moves a foreground `run_shell` command to the background (`{"id"}`). */
export const BACKGROUND = "_crumb/background";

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
  /** For a helper agent: its title, full brief and model, when Crumb sends them. */
  title?: string;
  brief?: string;
  model?: string;
  /** A `run_shell` command running in the foreground, which can move to the background. */
  backgroundable?: boolean;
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
      title: text(item.title),
      brief: text(item.brief) ?? text(item.prompt),
      model: text(item.model),
      backgroundable: item.backgroundable === true,
    },
  ];
}

/** Whether `item` is a running foreground command that can move to the background. */
export function canMoveToBackground(item: Pick<RunningItem, "backgroundable" | "status">): boolean {
  return item.backgroundable === true && isActive(item.status);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A helper agent a tool call started, as the chat draws it. */
export interface AgentBrief {
  id?: string;
  title: string;
  brief?: string;
  status?: string;
  activity?: string;
  tokens?: number;
  model?: string;
  elapsedMs?: number;
}

/** The `_meta` key a delegating tool call may carry its agents under. */
export const AGENTS_META = "com.elixpo.crumb/agents";

/**
 * The helper agents a tool call names, read defensively from
 * `_meta["com.elixpo.crumb/agents"]`, `_meta.crumb.agents`, or the call's raw
 * input (`agents` or `tasks`, as `spawn_agents` takes them). Entries without a
 * title or brief are dropped; unknown fields are ignored.
 */
export function toolAgents(update: { _meta?: unknown; rawInput?: unknown }): AgentBrief[] | undefined {
  const meta = (update._meta ?? {}) as Record<string, unknown>;
  const crumb = (meta.crumb ?? {}) as Record<string, unknown>;
  const input = (update.rawInput ?? {}) as Record<string, unknown>;
  const list = [meta[AGENTS_META], crumb.agents, input.agents, input.tasks].find(Array.isArray) as unknown[] | undefined;
  if (!list) {
    return undefined;
  }
  const agents = list.slice(0, 32).flatMap((entry, index): AgentBrief[] => {
    if (typeof entry === "string") {
      return entry.trim() ? [{ title: `Agent ${index + 1}`, brief: entry }] : [];
    }
    if (!entry || typeof entry !== "object") {
      return [];
    }
    const raw = entry as Record<string, unknown>;
    const brief = text(raw.brief) ?? text(raw.prompt) ?? text(raw.task) ?? text(raw.instructions);
    const title = text(raw.title) ?? text(raw.name) ?? text(raw.description);
    if (!title && !brief) {
      return [];
    }
    return [
      {
        id: text(raw.id),
        title: title ?? `Agent ${index + 1}`,
        brief,
        status: text(raw.status),
        activity: text(raw.activity),
        tokens: count(raw.tokens),
        model: text(raw.model),
        elapsedMs: count(raw.elapsedMs),
      },
    ];
  });
  return agents.length ? agents : undefined;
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

/** The final status line of an item that ended: for a command, Crumb's
 * activity says who stopped it or how it ended, and its last output line
 * (`npm run dev · stopped by you (signal 9) · last: ready`). */
export function finalStatus(item: RunningItem): string {
  return `${item.name} · ${item.activity || statusLabel(item.status)}`;
}

/**
 * Status lines for the items the user asked to stop that have now ended;
 * those are taken out of `stopping`. Items still stopping stay in it, and
 * items that are gone are dropped.
 */
export function stoppedNotes(stopping: Set<string>, items: RunningItem[]): string[] {
  const notes: string[] = [];
  for (const id of [...stopping]) {
    const item = items.find((candidate) => candidate.id === id);
    if (!item || !isActive(item.status)) {
      stopping.delete(id);
    }
    if (item && !isActive(item.status)) {
      notes.push(finalStatus(item));
    }
  }
  return notes;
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
