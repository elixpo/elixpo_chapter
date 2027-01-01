// Background sub-agents (`crumb acp` delegation): the notifications Crumb
// sends when one starts or reports, and the turns it starts itself after a
// report. No VS Code API here, so it can be checked on its own.

import { AgentBrief } from "./running";

/** The `_meta` key of the capability, and of the client's opt-in to agent-started turns. */
export const DELEGATION = "com.elixpo.crumb/delegation";
export const AGENT_STARTED = "_crumb/agent_started";
export const AGENT_REPORT = "_crumb/agent_report";
export const TURN_STARTED = "_crumb/turn_started";
export const TURN_FINISHED = "_crumb/turn_finished";

/** A sub-agent that started, as `_crumb/agent_started` sends it. */
export interface StartedAgent extends AgentBrief {
  id: string;
  write?: boolean;
  files?: string[];
}

/** A sub-agent's report, as `_crumb/agent_report` sends it. */
export interface AgentReport {
  id: string;
  title: string;
  status: string;
  /** The full report text. */
  report: string;
  firstLine?: string;
  tokens?: number;
  model?: string;
  elapsedMs?: number;
  changedFiles?: string[];
}

/** What one delegation notification means for the chat. */
export type DelegationEvent =
  | { kind: "agent"; agent: StartedAgent }
  | { kind: "report"; report: AgentReport }
  | { kind: "turnStarted"; reason: string }
  | { kind: "turnFinished"; stopReason?: string; error?: string };

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function paths(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const list = value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "").slice(0, 200);
  return list.length ? list : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * A delegation notification for `sessionId`, read defensively from untrusted
 * JSON. Other methods, other sessions and malformed params give `undefined`.
 */
export function delegationEvent(method: string, params: unknown, sessionId: string | undefined): DelegationEvent | undefined {
  const raw = record(params);
  if (!raw || !sessionId || raw.sessionId !== sessionId) {
    return undefined;
  }
  switch (method) {
    case AGENT_STARTED: {
      const agent = record(raw.agent);
      const id = text(agent?.id);
      if (!agent || !id) {
        return undefined;
      }
      return {
        kind: "agent",
        agent: {
          id,
          title: text(agent.title) ?? id,
          brief: text(agent.brief),
          status: text(agent.status) ?? "queued",
          activity: text(agent.activity),
          tokens: count(agent.tokens),
          model: text(agent.model),
          elapsedMs: count(agent.elapsedMs),
          write: agent.write === true ? true : undefined,
          files: paths(agent.files),
        },
      };
    }
    case AGENT_REPORT: {
      const report = record(raw.report);
      const id = text(report?.id);
      if (!report || !id) {
        return undefined;
      }
      return {
        kind: "report",
        report: {
          id,
          title: text(report.title) ?? id,
          status: text(report.status) ?? "done",
          report: typeof report.report === "string" ? report.report : "",
          firstLine: text(report.firstLine),
          tokens: count(report.tokens),
          model: text(report.model),
          elapsedMs: count(report.elapsedMs),
          changedFiles: paths(report.changedFiles),
        },
      };
    }
    case TURN_STARTED:
      return { kind: "turnStarted", reason: text(raw.reason) ?? "agent_report" };
    case TURN_FINISHED:
      return { kind: "turnFinished", stopReason: text(raw.stopReason), error: text(raw.error) };
    default:
      return undefined;
  }
}

/**
 * Whether a turn Crumb started itself is running. `start` is refused while
 * the user's own turn runs (Crumb does not start one then); `finish` ends
 * only a turn `start` opened.
 */
export class AgentTurns {
  private open = false;

  get active(): boolean {
    return this.open;
  }

  start(userTurnRunning: boolean): boolean {
    if (this.open || userTurnRunning) {
      return false;
    }
    this.open = true;
    return true;
  }

  finish(): boolean {
    const was = this.open;
    this.open = false;
    return was;
  }
}

/** A running-view entry, as the agent map draws it. */
export interface MapEntry {
  id: string;
  name: string;
  kind: string;
  status: string;
  title?: string;
}

/** Maps a sub-agent status onto the running view's. */
export function runningStatus(status: string): "running" | "done" | "failed" | "cancelled" {
  switch (status) {
    case "done":
    case "failed":
      return status;
    case "stopped":
    case "cancelled":
      return "cancelled";
    default:
      return "running";
  }
}

/**
 * The snapshot's items plus the sub-agents Crumb told about that it does not
 * list (an older running view), matched by id, title or name.
 */
export function withDelegated<T extends MapEntry>(items: T[], delegated: Iterable<T>): T[] {
  const seen = new Set(items.flatMap((item) => [item.id, item.title, item.name].filter((key): key is string => !!key)));
  const extra = [...delegated].filter((entry) => !seen.has(entry.id) && !seen.has(entry.title ?? entry.name));
  return [...items, ...extra];
}
