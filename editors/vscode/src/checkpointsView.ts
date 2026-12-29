// The "Checkpoints" view: the current session's rewind checkpoints, from
// Crumb's `_crumb/checkpoints`, and "Rewind to Here" with a diff preview
// (`_crumb/rewind/preview`) and confirmation before `_crumb/rewind`.
//
// Rewind is always the user's action from this view. The view is hidden
// unless the running crumb advertises `com.elixpo.crumb/rewind`.

import * as vscode from "vscode";
import { AgentConnection, AgentError } from "./acpClient";

/** The `agentCapabilities._meta` key that advertises the methods. */
export const REWIND_CAPABILITY = "com.elixpo.crumb/rewind";
/** The error code of a rewind refused because files changed after Crumb edited them. */
const CONFLICT = -32010;
const CONTEXT_KEY = "crumb.rewindAvailable";
const SCHEME = "crumb-rewind";
/** Diff tabs opened at most for one preview. */
const MAX_DIFFS = 10;

/** What the view needs from the chat: the open session, if any. */
export interface CurrentSession {
  agent: AgentConnection;
  sessionId: string;
  /** `agentCapabilities._meta` from `initialize`. */
  meta: Record<string, unknown>;
  /** Whether a turn is running. */
  busy: boolean;
}

export interface SessionSource {
  currentSession(): CurrentSession | undefined;
  readonly onDidChangeSession: vscode.Event<void>;
}

interface CheckpointFile {
  path: string;
  additions?: number | null;
  deletions?: number | null;
  restorable?: boolean;
  restored?: boolean;
}

interface Checkpoint {
  id: string;
  turn: number;
  startedAtMs?: number;
  files: CheckpointFile[];
  additions?: number;
  deletions?: number;
  rewound?: boolean;
}

interface FilePreview {
  path: string;
  action: "restore" | "remove" | "conflict" | "skip";
  reason?: string | null;
  existsNow?: boolean;
  existsAfter?: boolean;
  hidden?: boolean;
  current?: string | null;
  restored?: string | null;
}

interface RewindPreview {
  checkpointId: string;
  conflicts: boolean;
  files: FilePreview[];
}

interface RewindResult {
  restored?: string[];
  removed?: string[];
  overwritten?: string[];
  skipped?: { path: string; reason: string }[];
}

type Node = { kind: "checkpoint"; checkpoint: Checkpoint } | { kind: "file"; file: CheckpointFile };

/** Whether a running crumb offers the rewind methods. */
export function supportsRewind(meta: Record<string, unknown> | undefined): boolean {
  return Boolean(meta?.[REWIND_CAPABILITY]);
}

export class CheckpointsView implements vscode.TreeDataProvider<Node>, vscode.Disposable {
  static readonly viewType = "crumb.checkpoints";

  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly documents = new DiffDocuments();
  private readonly tree: vscode.TreeView<Node>;
  private readonly disposables: vscode.Disposable[] = [];
  private checkpoints: Checkpoint[] = [];
  private loading?: Promise<void>;

  constructor(
    private readonly source: SessionSource,
    private readonly log: vscode.OutputChannel,
  ) {
    this.tree = vscode.window.createTreeView(CheckpointsView.viewType, { treeDataProvider: this });
    this.disposables.push(
      this.tree,
      this.changed,
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this.documents),
      source.onDidChangeSession(() => void this.refresh()),
      vscode.commands.registerCommand("crumb.refreshCheckpoints", () => this.refresh()),
      vscode.commands.registerCommand("crumb.rewindToCheckpoint", (node?: Node) => this.rewindTo(node)),
      vscode.commands.registerCommand("crumb.undoLastEdit", () => this.undoLast()),
      vscode.commands.registerCommand("crumb.redoLastEdit", () => this.redo()),
    );
    void this.refresh();
  }

  /** Brings back the files of the last rewind, when they have not changed since. */
  private async redo(): Promise<void> {
    const session = this.source.currentSession();
    if (!session || !supportsRewind(session.meta) || session.busy) {
      void vscode.window.showInformationMessage("Redo needs an idle Crumb session with an edit that was undone.");
      return;
    }
    try {
      const result = (await session.agent.extension("_crumb/rewind/redo", {
        sessionId: session.sessionId,
      })) as RewindResult;
      const count = (result.restored?.length ?? 0) + (result.removed?.length ?? 0);
      const skipped = result.skipped?.length
        ? ` Skipped: ${result.skipped.map((file) => `${file.path} (${file.reason})`).join(", ")}.`
        : "";
      void vscode.window.showInformationMessage(`Redid ${count} file${count === 1 ? "" : "s"}.${skipped}`);
    } catch (error) {
      void vscode.window.showInformationMessage(`Redo failed: ${describe(error)}`);
    } finally {
      await this.refresh();
    }
  }

  /** Rewinds the newest turn that edited files, after the usual confirmation. */
  private async undoLast(): Promise<void> {
    await this.refresh();
    const checkpoint = [...this.checkpoints].reverse().find((candidate) => !candidate.rewound);
    if (!checkpoint) {
      void vscode.window.showInformationMessage("There is no edit by Crumb to undo in this session.");
      return;
    }
    await this.rewindTo({ kind: "checkpoint", checkpoint });
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  /** Reloads the list, for example after a turn. */
  refresh(): Promise<void> {
    // One load at a time; a refresh during a load runs after it.
    const next = (this.loading ?? Promise.resolve()).then(() => this.load());
    this.loading = next.finally(() => {
      if (this.loading === next) {
        this.loading = undefined;
      }
    });
    return next;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "file") {
      const item = new vscode.TreeItem(node.file.path, vscode.TreeItemCollapsibleState.None);
      item.description = counts(node.file.additions, node.file.deletions);
      if (node.file.restored) {
        item.description = `${item.description ?? ""} rewound`.trim();
      } else if (node.file.restorable === false) {
        item.description = `${item.description ?? ""} not restorable`.trim();
      }
      item.iconPath = new vscode.ThemeIcon("file");
      return item;
    }
    const checkpoint = node.checkpoint;
    const time = checkpoint.startedAtMs ? new Date(checkpoint.startedAtMs).toLocaleTimeString() : "";
    const item = new vscode.TreeItem(
      `Turn ${checkpoint.turn}${time ? ` · ${time}` : ""}`,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    const files = checkpoint.files.length;
    item.description = [
      `${files} file${files === 1 ? "" : "s"}`,
      counts(checkpoint.additions, checkpoint.deletions),
      checkpoint.rewound ? "rewound" : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    item.tooltip = `${checkpoint.id}\n${checkpoint.files.map((file) => file.path).join("\n")}`;
    item.iconPath = new vscode.ThemeIcon(checkpoint.rewound ? "history" : "git-commit");
    item.contextValue = "checkpoint";
    return item;
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      // Newest first.
      return [...this.checkpoints].reverse().map((checkpoint) => ({ kind: "checkpoint", checkpoint }));
    }
    return node.kind === "checkpoint" ? node.checkpoint.files.map((file) => ({ kind: "file", file })) : [];
  }

  private async load(): Promise<void> {
    const session = this.source.currentSession();
    const available = supportsRewind(session?.meta);
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, available);
    if (!session || !available) {
      this.checkpoints = [];
      this.tree.message = "Checkpoints appear here once Crumb edits files in this session.";
      this.changed.fire(undefined);
      return;
    }
    try {
      const result = (await session.agent.extension("_crumb/checkpoints", { sessionId: session.sessionId })) as {
        checkpoints?: Checkpoint[];
      };
      this.checkpoints = result.checkpoints ?? [];
      this.tree.message = this.checkpoints.length
        ? undefined
        : "No checkpoints yet. Each turn where Crumb edits files adds one.";
    } catch (error) {
      this.log.appendLine(`Could not list checkpoints: ${describe(error)}`);
      this.checkpoints = [];
      this.tree.message = "Checkpoints could not be loaded. See Crumb: Show Log.";
    }
    this.changed.fire(undefined);
  }

  private async rewindTo(node?: Node): Promise<void> {
    if (node?.kind !== "checkpoint") {
      return;
    }
    const session = this.source.currentSession();
    if (!session || !supportsRewind(session.meta)) {
      void vscode.window.showInformationMessage("Rewind is not available: no Crumb session is open.");
      return;
    }
    if (session.busy) {
      void vscode.window.showInformationMessage("Wait for the current turn to finish, or stop it, before rewinding.");
      return;
    }
    const target = { sessionId: session.sessionId, checkpointId: node.checkpoint.id };
    try {
      const preview = (await session.agent.extension("_crumb/rewind/preview", target)) as RewindPreview;
      const changing = preview.files.filter((file) => file.action !== "skip");
      if (!changing.length) {
        void vscode.window.showInformationMessage(
          `Nothing to rewind for turn ${node.checkpoint.turn}.${skippedNote(preview.files)}`,
        );
        return;
      }
      await this.showDiffs(node.checkpoint, preview);
      const force = await confirm(node.checkpoint, preview);
      if (force === undefined) {
        return;
      }
      const result = (await session.agent.extension("_crumb/rewind", { ...target, force })) as RewindResult;
      void vscode.window.showInformationMessage(summary(node.checkpoint, result));
    } catch (error) {
      const message =
        error instanceof AgentError && error.code === CONFLICT
          ? `A file changed again since the preview, so nothing was rewound. ${describe(error)}`
          : `Rewind failed: ${describe(error)}`;
      void vscode.window.showErrorMessage(message);
    } finally {
      await this.refresh();
    }
  }

  /** Opens each previewed file in VS Code's diff editor: now on the left, after the rewind on the right. */
  private async showDiffs(checkpoint: Checkpoint, preview: RewindPreview): Promise<void> {
    const shown = preview.files.filter((file) => file.action !== "skip" && !file.hidden).slice(0, MAX_DIFFS);
    const pairs = shown.map((file) => {
      const now = this.documents.add(checkpoint.id, "now", file.path, file.current ?? "");
      const after = this.documents.add(checkpoint.id, "after", file.path, file.restored ?? "");
      return { file, now, after };
    });
    if (!pairs.length) {
      return;
    }
    const title = `Rewind to before turn ${checkpoint.turn}`;
    if (pairs.length > 1 && (await vscode.commands.getCommands(true)).includes("vscode.changes")) {
      await vscode.commands.executeCommand(
        "vscode.changes",
        title,
        pairs.map((pair) => [pair.now, pair.now, pair.after]),
      );
      return;
    }
    for (const pair of pairs) {
      await vscode.commands.executeCommand(
        "vscode.diff",
        pair.now,
        pair.after,
        `${pair.file.path} (now ↔ after rewind)`,
        { preview: pairs.length === 1 },
      );
    }
  }
}

/**
 * Asks before rewinding. Returns `false` for a plain rewind, `true` to force
 * one over conflicting files (only after a second confirmation), or
 * `undefined` when the user cancels.
 */
async function confirm(checkpoint: Checkpoint, preview: RewindPreview): Promise<boolean | undefined> {
  const lines = preview.files.map(describeFile);
  if (!preview.conflicts) {
    const picked = await vscode.window.showWarningMessage(
      `Rewind Crumb's edits to before turn ${checkpoint.turn}?`,
      { modal: true, detail: `${lines.join("\n")}\n\nThe conversation is not changed.` },
      "Rewind",
    );
    return picked === "Rewind" ? false : undefined;
  }
  const conflicting = preview.files.filter((file) => file.action === "conflict").map((file) => file.path);
  const first = await vscode.window.showWarningMessage(
    `${conflicting.length} file${conflicting.length === 1 ? " has" : "s have"} changed since Crumb edited ${
      conflicting.length === 1 ? "it" : "them"
    }, possibly by you.`,
    {
      modal: true,
      detail:
        `Changed since Crumb's edit:\n${conflicting.join("\n")}\n\n` +
        "Rewinding would replace those changes, so Crumb will not rewind unless you choose to. " +
        `\n\nAll files:\n${lines.join("\n")}`,
    },
    "Replace My Changes…",
  );
  if (first !== "Replace My Changes…") {
    return undefined;
  }
  const second = await vscode.window.showWarningMessage(
    `Replace your changes in ${conflicting.join(", ")}?`,
    {
      modal: true,
      detail:
        "Crumb keeps a copy of each replaced file in the session folder (.crumb/sessions/crumb/<session>/rewind/), " +
        "but VS Code cannot undo this.",
    },
    "Replace and Rewind",
  );
  return second === "Replace and Rewind" ? true : undefined;
}

function describeFile(file: FilePreview): string {
  const hidden = file.hidden ? " (content not shown)" : "";
  switch (file.action) {
    case "restore":
      return `Restore ${file.path}${file.existsNow ? "" : " (recreated)"}${hidden}`;
    case "remove":
      return `Remove ${file.path} (Crumb created it; a copy is kept)${hidden}`;
    case "conflict":
      return `Changed since Crumb's edit: ${file.path}${hidden}`;
    case "skip":
      return `Leave ${file.path}: ${file.reason ?? "cannot be restored"}`;
  }
}

function skippedNote(files: FilePreview[]): string {
  const skipped = files.filter((file) => file.action === "skip");
  return skipped.length ? ` Left alone: ${skipped.map((file) => `${file.path} (${file.reason ?? "?"})`).join(", ")}.` : "";
}

function summary(checkpoint: Checkpoint, result: RewindResult): string {
  const parts = [
    result.restored?.length ? `restored ${result.restored.join(", ")}` : undefined,
    result.removed?.length ? `removed ${result.removed.join(", ")}` : undefined,
    result.overwritten?.length ? `replaced your changes in ${result.overwritten.join(", ")} (copies kept)` : undefined,
    result.skipped?.length
      ? `left alone ${result.skipped.map((skip) => `${skip.path} (${skip.reason})`).join(", ")}`
      : undefined,
  ].filter(Boolean);
  return `Rewound to before turn ${checkpoint.turn}: ${parts.length ? parts.join("; ") : "no file changes"}.`;
}

function counts(additions?: number | null, deletions?: number | null): string | undefined {
  if (typeof additions !== "number" || typeof deletions !== "number") {
    return undefined;
  }
  return `+${additions} −${deletions}`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read-only documents holding preview text for the diff editor. */
class DiffDocuments implements vscode.TextDocumentContentProvider {
  private readonly texts = new Map<string, string>();
  private next = 0;

  add(checkpoint: string, side: "now" | "after", path: string, text: string): vscode.Uri {
    // A fresh query each time, so an earlier preview is never shown from cache.
    const uri = vscode.Uri.from({
      scheme: SCHEME,
      path: `/${checkpoint}/${side}/${path.replace(/^\/+/, "")}`,
      query: String(this.next++),
    });
    this.texts.set(uri.toString(), text);
    // Keep memory bounded: drop the oldest previews.
    while (this.texts.size > 200) {
      const oldest = this.texts.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.texts.delete(oldest);
    }
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.toString()) ?? "";
  }
}
