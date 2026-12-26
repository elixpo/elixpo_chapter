// The agent's plan and slash commands, read from ACP `session/update`
// notifications and checked before they reach the webview.

import { SessionUpdate } from "./acpClient";

export type PlanStatus = "pending" | "in_progress" | "completed";
export type PlanPriority = "high" | "medium" | "low";

export interface PlanEntry {
  content: string;
  priority: PlanPriority;
  status: PlanStatus;
}

export interface SlashCommand {
  name: string;
  description: string;
  hint?: string;
}

const MAX_ENTRIES = 200;
const MAX_COMMANDS = 200;
const MAX_TEXT = 2_000;
/** Sessions whose command lists are kept; only the current one is shown. */
const MAX_SESSIONS = 4;

const STATUSES: readonly string[] = ["pending", "in_progress", "completed"];
const PRIORITIES: readonly string[] = ["high", "medium", "low"];

/** The entries of a `plan` update. Each update replaces the whole plan. */
export function planEntries(update: SessionUpdate): PlanEntry[] {
  const entries = (update as { entries?: unknown }).entries;
  if (!Array.isArray(entries)) {
    return [];
  }
  return entries.slice(0, MAX_ENTRIES).flatMap((raw: unknown) => {
    const entry = raw as { content?: unknown; priority?: unknown; status?: unknown } | null;
    if (!entry || typeof entry.content !== "string") {
      return [];
    }
    const status = STATUSES.includes(String(entry.status)) ? (entry.status as PlanStatus) : "pending";
    const priority = PRIORITIES.includes(String(entry.priority)) ? (entry.priority as PlanPriority) : "medium";
    return [{ content: clip(entry.content), priority, status }];
  });
}

/** The commands of an `available_commands_update`. */
export function slashCommands(update: SessionUpdate): SlashCommand[] {
  const commands = (update as { availableCommands?: unknown }).availableCommands;
  if (!Array.isArray(commands)) {
    return [];
  }
  const seen = new Set<string>();
  return commands.slice(0, MAX_COMMANDS).flatMap((raw: unknown) => {
    const command = raw as { name?: unknown; description?: unknown; input?: { hint?: unknown } | null } | null;
    const name = typeof command?.name === "string" ? command.name.replace(/^\//, "").trim() : "";
    if (!name || /\s/.test(name) || seen.has(name)) {
      return [];
    }
    seen.add(name);
    const description = typeof command?.description === "string" ? clip(command.description) : "";
    const hint = typeof command?.input?.hint === "string" && command.input.hint ? clip(command.input.hint) : undefined;
    return [{ name: clip(name), description, hint }];
  });
}

/**
 * The latest command list of each recent session. Crumb can send the list
 * before `session/new` has answered, so lists are kept by session id until
 * the view knows which session is its own.
 */
export class CommandLists {
  private readonly lists = new Map<string, SlashCommand[]>();

  set(sessionId: string, commands: SlashCommand[]): void {
    this.lists.delete(sessionId);
    this.lists.set(sessionId, commands);
    while (this.lists.size > MAX_SESSIONS) {
      const oldest = this.lists.keys().next().value as string;
      this.lists.delete(oldest);
    }
  }

  get(sessionId: string): SlashCommand[] {
    return this.lists.get(sessionId) ?? [];
  }

  clear(): void {
    this.lists.clear();
  }
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
}
