// The memory map's host side: lists memory for the chat webview's map and
// runs the user's clicks there through Crumb's `_crumb/memory/*` methods
// (#647). Every change starts with the user; forgetting, and accepting a rule
// that mentions tools or credentials, ask once more in a modal. The agent
// checks scope, validation and the secret scan again on its side.

import * as vscode from "vscode";

export type MemoryMapAction = "accept" | "reject" | "forget" | "edit" | "update";

/** A click in the map, as the webview sends it. Treated as untrusted input. */
export interface MemoryMapMessage {
  type: "memory";
  action?: MemoryMapAction;
  id?: string;
  summary?: string;
  body?: string;
  entryType?: string;
  tags?: string[];
}

/** What the map draws: proposals, this project's and global entries, and other projects' (read only). */
export interface MemoryListing {
  proposals: unknown[];
  entries: unknown[];
  others: unknown[];
  staleAfterDays?: number;
  now?: number;
}

interface Extensions {
  extension(method: `_${string}`, params: unknown): Promise<unknown>;
}

const ACTIONS: readonly MemoryMapAction[] = ["accept", "reject", "forget", "edit", "update"];
const ID = /^(m_[0-9a-f]{12}|p_[0-9a-f]{12}|mem_[0-9a-f]{24})$/;
const MAX_TAGS = 16;

/** Lists memory for the map, other projects included. */
export async function listMemory(connection: Extensions, sessionId: string): Promise<MemoryListing> {
  const listed = (await connection.extension("_crumb/memory/list", { sessionId, all: true })) as Partial<MemoryListing> | null;
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  return {
    proposals: list(listed?.proposals),
    entries: list(listed?.entries),
    others: list(listed?.others),
    staleAfterDays: typeof listed?.staleAfterDays === "number" ? listed.staleAfterDays : undefined,
    now: typeof listed?.now === "number" ? listed.now : undefined,
  };
}

/** Checks a map message; `undefined` when it is not a well-formed action. */
export function parseAction(message: unknown): Required<Pick<MemoryMapMessage, "action" | "id">> & MemoryMapMessage | undefined {
  if (!message || typeof message !== "object") {
    return undefined;
  }
  const raw = message as Record<string, unknown>;
  const action = ACTIONS.find((name) => name === raw.action);
  const id = typeof raw.id === "string" && ID.test(raw.id) ? raw.id : undefined;
  if (!action || !id) {
    return undefined;
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.trim()).filter(Boolean).slice(0, MAX_TAGS)
    : undefined;
  return { type: "memory", action, id, summary: text(raw.summary), body: text(raw.body), entryType: text(raw.entryType), tags };
}

/**
 * Runs one map action. Returns false when the user cancelled it in a modal.
 * Errors from the agent (a refused secret, an unknown id) are thrown.
 */
export async function runMemoryAction(connection: Extensions, sessionId: string, message: unknown): Promise<boolean> {
  const parsed = parseAction(message);
  if (!parsed) {
    return false;
  }
  const { action, id } = parsed;
  const call = (method: MemoryMapAction, params: Record<string, unknown> = {}) =>
    connection.extension(`_crumb/memory/${method}`, { ...params, sessionId, id });
  switch (action) {
    case "forget":
      if (!(await confirm("Forget this memory?", parsed.summary ?? "", "Forget"))) {
        return false;
      }
      await call("forget");
      return true;
    case "accept":
      return accept(call, parsed.summary ?? "");
    case "edit":
      if (!parsed.summary?.trim()) {
        return false;
      }
      await call("edit", { summary: parsed.summary, body: parsed.body });
      return true;
    case "update":
      if (!parsed.summary?.trim()) {
        return false;
      }
      await call("update", { summary: parsed.summary, body: parsed.body, type: parsed.entryType, tags: parsed.tags });
      return true;
    case "reject":
      await call("reject");
      return true;
  }
}

async function accept(
  call: (method: MemoryMapAction, params?: Record<string, unknown>) => Promise<unknown>,
  summary: string,
): Promise<boolean> {
  try {
    await call("accept");
    return true;
  } catch (error) {
    if (!/second confirmation/.test(describe(error))) {
      throw error;
    }
  }
  const sensitive = "This rule mentions tools, permissions, network or credentials. Memory never grants them.";
  if (!(await confirm(sensitive, summary, "Accept Anyway"))) {
    return false;
  }
  await call("accept", { confirmed: true });
  return true;
}

async function confirm(message: string, detail: string, action: string): Promise<boolean> {
  return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
