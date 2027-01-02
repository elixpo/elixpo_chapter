// Rewind and fork from a sent message: which menu items the connected Crumb
// supports, and which sent messages each action names to it.

/** The items of a sent message's menu the connected Crumb supports. */
export interface BranchMenu {
  /** "Rewind to here": the conversation goes back, the text returns to the box. */
  rewind: boolean;
  /** "Rewind conversation and code": also puts back files Crumb changed since. */
  rewindCode: boolean;
  /** "Fork from here": a new session with the conversation up to this reply. */
  fork: boolean;
}

export const EDIT_CAPABILITY = "com.elixpo.crumb/edit-message";
export const REWIND_CODE_CAPABILITY = "com.elixpo.crumb/rewind-code";
export const FORK_CAPABILITY = "com.elixpo.crumb/fork";

/** The menu items `meta` (the agent's `agentCapabilities._meta`) allows. */
export function branchMenu(meta: Record<string, unknown>): BranchMenu {
  const rewind = meta[EDIT_CAPABILITY] === true;
  return {
    rewind,
    rewindCode: rewind && meta[REWIND_CODE_CAPABILITY] === true,
    fork: meta[FORK_CAPABILITY] === true,
  };
}

/**
 * The texts of the sent messages Crumb is asked to drop, oldest first.
 * Rewinding drops message `id` and every later one; forking keeps `id` and
 * its reply, so only the later ones are left out of the fork.
 */
export function droppedMessages(sent: Iterable<[number, string]>, id: number, action: "rewind" | "fork"): string[] {
  return [...sent]
    .filter(([key]) => (action === "rewind" ? key >= id : key > id))
    .sort(([a], [b]) => a - b)
    .map(([, text]) => text);
}

/** A one-line summary of the files a rewind put back, from its `files` report. */
export function restoredSummary(files: unknown): string {
  const report = (files ?? {}) as { restored?: unknown; removed?: unknown; skipped?: unknown };
  const count = (list: unknown) => (Array.isArray(list) ? list.length : 0);
  const restored = count(report.restored) + count(report.removed);
  const skipped = count(report.skipped);
  if (!restored && !skipped) {
    return "No file changes to restore.";
  }
  const parts = [`${restored} file${restored === 1 ? "" : "s"} restored`];
  if (skipped) {
    parts.push(`${skipped} left alone because they changed since Crumb edited them`);
  }
  return `Code rewound: ${parts.join(", ")}.`;
}
