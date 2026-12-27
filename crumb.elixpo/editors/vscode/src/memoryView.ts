// The "Memory" view: proposals waiting for review and the active memory of the
// session's project, from Crumb's `_crumb/memory/*` methods (#647). Every
// change is the user's action here. The view is hidden unless the running
// crumb advertises `com.elixpo.crumb/memory`.

import * as vscode from "vscode";
import type { CurrentSession, SessionSource } from "./checkpointsView";

/** The `agentCapabilities._meta` key that advertises the methods. */
const CAPABILITY = "com.elixpo.crumb/memory";
const CONTEXT_KEY = "crumb.memoryAvailable";
const VIEW_ID = "crumb.memory";
const SCHEME = "crumb-memory";

interface MemoryEntry {
  id: string;
  type: string;
  scope: string;
  summary: string;
  body: string;
  tainted: boolean;
  needsConfirmation: boolean;
}

type Node =
  | { kind: "group"; label: string; proposals: boolean }
  | { kind: "entry"; entry: MemoryEntry; proposed: boolean };

export class MemoryView implements vscode.TreeDataProvider<Node>, vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly tree: vscode.TreeView<Node>;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly documents = new Map<string, string>();
  private proposals: MemoryEntry[] = [];
  private entries: MemoryEntry[] = [];
  /** Only the latest load may update the view. */
  private generation = 0;

  constructor(
    private readonly source: SessionSource,
    private readonly log: vscode.OutputChannel,
  ) {
    this.tree = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    const command = (name: string, run: (node?: Node) => unknown) => vscode.commands.registerCommand(name, run);
    this.disposables.push(
      this.tree,
      this.changed,
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this),
      source.onDidChangeSession(() => void this.refresh()),
      command("crumb.memory.refresh", () => this.refresh()),
      command("crumb.memory.open", (node) => this.open(node)),
      command("crumb.memory.accept", (node) => this.accept(node)),
      command("crumb.memory.edit", (node) => this.edit(node)),
      command("crumb.memory.reject", (node) => this.reject(node)),
      command("crumb.memory.forget", (node) => this.forget(node)),
    );
    void this.refresh();
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.documents.get(uri.path) ?? "";
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "group") {
      return new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.Expanded);
    }
    const { entry, proposed } = node;
    const item = new vscode.TreeItem(entry.summary);
    item.description = [entry.type, entry.scope, entry.tainted ? "tainted" : undefined].filter(Boolean).join(" · ");
    // A plain string, so memory text is never read as Markdown.
    item.tooltip = text(entry);
    item.iconPath = new vscode.ThemeIcon(entry.tainted ? "warning" : proposed ? "question" : "book");
    item.contextValue = proposed ? "memoryProposal" : "memoryEntry";
    item.command = { command: "crumb.memory.open", title: "Open", arguments: [node] };
    return item;
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const groups: Node[] = [];
      if (this.proposals.length) {
        groups.push({ kind: "group", label: `To review (${this.proposals.length})`, proposals: true });
      }
      if (this.entries.length) {
        groups.push({ kind: "group", label: `Active (${this.entries.length})`, proposals: false });
      }
      return groups;
    }
    if (node.kind !== "group") {
      return [];
    }
    const list = node.proposals ? this.proposals : this.entries;
    return list.map((entry) => ({ kind: "entry", entry, proposed: node.proposals }));
  }

  private session(): CurrentSession | undefined {
    const session = this.source.currentSession();
    return session?.meta[CAPABILITY] === true ? session : undefined;
  }

  private async refresh(): Promise<void> {
    const generation = ++this.generation;
    const session = this.session();
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, session !== undefined);
    let proposals: MemoryEntry[] = [];
    let entries: MemoryEntry[] = [];
    let message: string | undefined;
    if (session) {
      try {
        const result = (await session.agent.extension("_crumb/memory/list", { sessionId: session.sessionId })) as {
          proposals?: MemoryEntry[];
          entries?: MemoryEntry[];
        };
        proposals = result.proposals ?? [];
        entries = result.entries ?? [];
        if (!proposals.length && !entries.length) {
          message = "No memory yet. Crumb's proposals appear here for you to review.";
        }
      } catch (error) {
        this.log.appendLine(`Could not list memory: ${describe(error)}`);
        message = "Memory could not be loaded. See Crumb: Show Log.";
      }
    }
    if (generation !== this.generation) {
      return;
    }
    this.proposals = proposals;
    this.entries = entries;
    this.tree.message = message;
    this.tree.badge = proposals.length
      ? { value: proposals.length, tooltip: `${proposals.length} memory proposals to review` }
      : undefined;
    this.changed.fire(undefined);
  }

  private async open(node?: Node): Promise<void> {
    if (node?.kind !== "entry") {
      return;
    }
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${node.entry.id}.txt` });
    this.documents.set(uri.path, text(node.entry));
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
  }

  private async accept(node?: Node): Promise<void> {
    if (node?.kind !== "entry" || !node.proposed) {
      return;
    }
    const { entry } = node;
    if (!(await confirm("Accept this as memory?", text(entry), "Accept"))) {
      return;
    }
    const sensitive = "This rule mentions tools, permissions, network or credentials. Memory never grants them.";
    if (entry.needsConfirmation && !(await confirm(sensitive, entry.summary, "Accept Anyway"))) {
      return;
    }
    await this.send("accept", entry.id, { confirmed: entry.needsConfirmation });
  }

  private async edit(node?: Node): Promise<void> {
    if (node?.kind !== "entry" || !node.proposed) {
      return;
    }
    const summary = await vscode.window.showInputBox({ title: "Edit the summary", value: node.entry.summary });
    if (summary?.trim()) {
      await this.send("edit", node.entry.id, { summary });
    }
  }

  private async reject(node?: Node): Promise<void> {
    if (node?.kind === "entry" && node.proposed && (await confirm("Reject this proposal?", node.entry.summary, "Reject"))) {
      await this.send("reject", node.entry.id);
    }
  }

  private async forget(node?: Node): Promise<void> {
    if (node?.kind === "entry" && !node.proposed && (await confirm("Forget this memory?", node.entry.summary, "Forget"))) {
      await this.send("forget", node.entry.id);
    }
  }

  private async send(method: string, id: string, extra: Record<string, unknown> = {}): Promise<void> {
    const session = this.session();
    if (!session) {
      return;
    }
    try {
      await session.agent.extension(`_crumb/memory/${method}`, { ...extra, sessionId: session.sessionId, id });
    } catch (error) {
      void vscode.window.showErrorMessage(`Crumb memory: ${describe(error)}`);
    }
    await this.refresh();
  }
}

function text(entry: MemoryEntry): string {
  const origin = entry.tainted ? "\nTainted: the session had read web, MCP or Discord content." : "";
  return `${entry.summary}\n${entry.type} · ${entry.scope}${origin}\n\n${entry.body}`;
}

async function confirm(message: string, detail: string, action: string): Promise<boolean> {
  return (await vscode.window.showWarningMessage(message, { modal: true, detail }, action)) === action;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
