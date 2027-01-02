// The Running view: what the chat's `crumb acp` is running (helper agents,
// background commands and local agent jobs) as a tree in the Crumb sidebar,
// kept current by `_crumb/running_changed` (#650). Each item can be stopped
// after a confirmation, its output opened as a read-only document, and a
// pending approval revealed in the chat. A status-bar entry counts what is
// running, and a notification says when something needs approval or
// finishes while the Crumb views are hidden. All of it exists only when
// `crumb acp` advertises `com.elixpo.crumb/running`.

import * as vscode from "vscode";
import { AgentConnection, InitializeResult } from "./acpClient";
import {
  BACKGROUND,
  CHANGED,
  OUTPUT,
  RUNNING,
  RunningItem,
  RunningSnapshot,
  RunningStatus,
  STOP,
  canMoveToBackground,
  describeItem,
  finalStatus,
  isActive,
  itemDetails,
  parseSnapshot,
  runningMethods,
  statusLabel,
  stopEffect,
  transitions,
} from "./running";

/** The context key the view and its commands are shown under. */
const CONTEXT_KEY = "crumb.running";
const VIEW_ID = "crumb.running";
/** Read-only documents for an item's output. */
const SCHEME = "crumb-running";
/** Notifications shown for one update at most; the rest are summed up. */
const MAX_NOTIFICATIONS = 3;

/** The part of the chat view the Running view needs: the shared `crumb acp`.
 * PR #590's Discord inbox declares the same events in `discordInbox.ts`. */
export interface AgentHost {
  onDidChangeAgent: vscode.Event<{ connection: AgentConnection; info: InitializeResult } | undefined>;
  onAgentNotification: vscode.Event<{ method: string; params: unknown }>;
  /** Whether the chat is on screen. */
  readonly visible: boolean;
}

export class RunningView
  implements vscode.TreeDataProvider<RunningItem>, vscode.TextDocumentContentProvider, vscode.Disposable
{
  private connection?: AgentConnection;
  private methods = new Set<string>();
  private items: RunningItem[] = [];
  /** Statuses of the last snapshot, to tell what changed. */
  private statuses?: Map<string, RunningStatus>;
  private view?: vscode.TreeView<RunningItem>;
  private statusBar?: vscode.StatusBarItem;
  private readonly treeChanged = new vscode.EventEmitter<void>();
  private readonly documentChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly disposables: vscode.Disposable[] = [];
  readonly onDidChangeTreeData = this.treeChanged.event;
  readonly onDidChange = this.documentChanged.event;

  constructor(
    private readonly host: AgentHost,
    private readonly log: vscode.OutputChannel,
  ) {}

  /** Creates the view, status-bar entry and commands, and follows the chat's `crumb acp`. */
  register(): this {
    this.view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    this.statusBar.command = `${VIEW_ID}.focus`;
    this.statusBar.name = "Crumb running";
    const command = (name: string, run: (item?: RunningItem | string) => unknown) =>
      vscode.commands.registerCommand(name, run);
    this.disposables.push(
      this.view,
      this.statusBar,
      this.treeChanged,
      this.documentChanged,
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this),
      this.host.onDidChangeAgent((agent) => {
        const methods = agent ? runningMethods(agent.info.agentCapabilities?._meta) : undefined;
        this.attach(methods && agent ? agent.connection : undefined, methods);
      }),
      this.host.onAgentNotification(({ method, params }) => {
        if (method === CHANGED && this.connection) {
          this.apply(parseSnapshot(params));
        }
      }),
      command("crumb.running.refresh", () => this.refresh()),
      command("crumb.running.stop", (item) => this.stop(this.find(item))),
      command("crumb.running.moveToBackground", (item) => this.moveToBackground(this.find(item))),
      command("crumb.running.openOutput", (item) => this.openOutput(this.find(item))),
      command("crumb.running.revealApproval", () => this.revealApproval()),
    );
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, false);
    return this;
  }

  getTreeItem(item: RunningItem): vscode.TreeItem {
    const tree = new vscode.TreeItem(item.name);
    tree.id = item.id;
    tree.description = describeItem(item);
    // A plain string, so names and output are never read as Markdown.
    tree.tooltip = itemDetails(item);
    tree.iconPath = statusIcon(item.status);
    const state = canMoveToBackground(item)
      ? "foreground"
      : item.status === "waiting_for_approval"
        ? "approval"
        : isActive(item.status)
          ? "active"
          : "finished";
    tree.contextValue = `runningItem.${state}`;
    tree.command = { command: "crumb.running.openOutput", title: "Open Output", arguments: [item.id] };
    return tree;
  }

  getChildren(element?: RunningItem): RunningItem[] {
    return element ? [] : this.items;
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const id = new URLSearchParams(uri.query).get("id") ?? "";
    const item = this.items.find((candidate) => candidate.id === id);
    if (this.connection && this.methods.has(OUTPUT)) {
      try {
        const result = (await this.connection.extensionRequest(OUTPUT, { id })) as { text?: unknown };
        if (typeof result.text === "string") {
          return result.text;
        }
      } catch (error) {
        this.log.appendLine(`Could not read the output of ${id}: ${describe(error)}`);
      }
    }
    return item ? itemDetails(item) : "This item is no longer running.";
  }

  dispose(): void {
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  private attach(connection: AgentConnection | undefined, methods: Set<string> | undefined): void {
    this.connection = connection;
    this.methods = methods ?? new Set();
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, connection !== undefined);
    if (connection) {
      void this.refresh();
      return;
    }
    this.items = [];
    this.statuses = undefined;
    this.statusBar?.hide();
    this.treeChanged.fire();
  }

  /** Fetches the snapshot, which also asks `crumb acp` to send changes. */
  private async refresh(): Promise<void> {
    const connection = this.connection;
    if (!connection) {
      return;
    }
    try {
      this.apply(parseSnapshot(await connection.extensionRequest(RUNNING, {})));
    } catch (error) {
      this.log.appendLine(`Could not list what Crumb is running: ${describe(error)}`);
    }
  }

  private apply(snapshot: RunningSnapshot): void {
    const changes = transitions(this.statuses, snapshot.items);
    this.statuses = new Map(snapshot.items.map((item) => [item.id, item.status]));
    this.items = snapshot.items;
    this.treeChanged.fire();
    this.updateStatusBar(snapshot);
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === SCHEME) {
        this.documentChanged.fire(document.uri);
      }
    }
    if (!this.view?.visible && !this.host.visible) {
      this.announce(changes.approvals, changes.finished);
    }
  }

  private updateStatusBar(snapshot: RunningSnapshot): void {
    if (!this.statusBar) {
      return;
    }
    if (snapshot.active === 0) {
      this.statusBar.hide();
      return;
    }
    const waiting = snapshot.items.filter((item) => item.status === "waiting_for_approval").length;
    this.statusBar.text = waiting
      ? `$(bell-dot) Crumb: ${snapshot.active} running, ${waiting} need approval`
      : `$(sync~spin) Crumb: ${snapshot.active} running`;
    this.statusBar.tooltip = "Show what Crumb is running";
    this.statusBar.show();
  }

  /** Notifications for approvals first, then finished items. */
  private announce(approvals: RunningItem[], finished: RunningItem[]): void {
    const notices = [
      ...approvals.map((item) => ({ item, text: `${item.name} needs your approval${item.approval ? ` to run ${item.approval}` : ""}.` })),
      ...finished.map((item) => ({ item, text: finishedText(item) })),
    ];
    for (const { item, text } of notices.slice(0, MAX_NOTIFICATIONS)) {
      const waiting = item.status === "waiting_for_approval";
      const action = waiting ? "Show Approval" : "Show";
      const show = waiting
        ? vscode.window.showWarningMessage(`Crumb: ${text}`, action)
        : vscode.window.showInformationMessage(`Crumb: ${text}`, action);
      void show.then((picked) => {
        if (picked === action) {
          void (waiting ? this.revealApproval() : vscode.commands.executeCommand(`${VIEW_ID}.focus`));
        }
      });
    }
    const more = notices.length - MAX_NOTIFICATIONS;
    if (more > 0) {
      void vscode.window.showInformationMessage(`Crumb: ${more} more updates in the Running view.`);
    }
  }

  private find(item: RunningItem | string | undefined): RunningItem | undefined {
    const id = typeof item === "string" ? item : (item?.id ?? this.view?.selection[0]?.id);
    return this.items.find((candidate) => candidate.id === id);
  }

  private async stop(item: RunningItem | undefined): Promise<void> {
    const connection = this.connection;
    if (!item || !connection) {
      return;
    }
    if (!isActive(item.status)) {
      void vscode.window.showInformationMessage(`${item.name} is ${statusLabel(item.status)}; there is nothing to stop.`);
      return;
    }
    const picked = await vscode.window.showWarningMessage(
      `Stop ${item.name}?`,
      { modal: true, detail: stopEffect(item.kind) },
      "Stop",
    );
    if (picked !== "Stop") {
      return;
    }
    try {
      await connection.extensionRequest(STOP, { id: item.id });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not stop ${item.name}: ${describe(error)}`);
      return;
    }
    await this.refresh();
    const ended = this.items.find((candidate) => candidate.id === item.id && !isActive(candidate.status));
    if (ended) {
      void vscode.window.showInformationMessage(`Crumb: ${finalStatus(ended)}`);
    }
  }

  /** A foreground command keeps running as a background job; the agent's turn carries on. */
  private async moveToBackground(item: RunningItem | undefined): Promise<void> {
    const connection = this.connection;
    if (!item || !connection) {
      return;
    }
    if (!canMoveToBackground(item)) {
      void vscode.window.showInformationMessage(`${item.name} is not a command running in the foreground.`);
      return;
    }
    if (!this.methods.has(BACKGROUND)) {
      void vscode.window.showInformationMessage("This version of Crumb cannot move commands to the background.");
      return;
    }
    try {
      await connection.extensionRequest(BACKGROUND, { id: item.id });
    } catch (error) {
      void vscode.window.showErrorMessage(`Could not move ${item.name} to the background: ${describe(error)}`);
    }
    await this.refresh();
  }

  private async openOutput(item: RunningItem | undefined): Promise<void> {
    if (!item) {
      return;
    }
    const uri = vscode.Uri.from({
      scheme: SCHEME,
      path: `/${item.name.replace(/[\\/]/g, "-")}`,
      query: new URLSearchParams({ id: item.id }).toString(),
    });
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true });
  }

  /** Approvals show in the chat, so this brings the chat forward. */
  private async revealApproval(): Promise<void> {
    await vscode.commands.executeCommand("crumb.chat.focus");
  }
}

function statusIcon(status: RunningStatus): vscode.ThemeIcon {
  switch (status) {
    case "running":
      return new vscode.ThemeIcon("sync~spin");
    case "waiting_for_approval":
      return new vscode.ThemeIcon("bell-dot", new vscode.ThemeColor("notificationsWarningIcon.foreground"));
    case "done":
      return new vscode.ThemeIcon("pass", new vscode.ThemeColor("testing.iconPassed"));
    case "failed":
      return new vscode.ThemeIcon("error", new vscode.ThemeColor("testing.iconFailed"));
    case "cancelled":
      return new vscode.ThemeIcon("circle-slash");
  }
}

function finishedLabel(status: RunningStatus): string {
  return status === "done" ? "finished" : statusLabel(status);
}

/** `cargo build finished.`; a command adds who stopped it or how it ended. */
function finishedText(item: RunningItem): string {
  const detail = item.kind === "command" && item.activity ? ` · ${item.activity}` : "";
  return `${item.name} ${finishedLabel(item.status)}${detail}.`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
