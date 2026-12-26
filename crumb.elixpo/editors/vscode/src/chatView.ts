// The Crumb chat sidebar: a webview that talks to one `crumb acp` process.

import * as os from "os";
import * as vscode from "vscode";
import { CurrentSession, SessionSource } from "./checkpointsView";
import {
  AgentConnection,
  InitializeResult,
  SessionSetup,
  PermissionAnswer,
  PermissionRequest,
  SessionInfo,
  SessionUpdate,
  TextContent,
  ToolCallContent,
} from "./acpClient";
import { ApprovalFromWebview, ApprovalToWebview, Approvals, CHAT_GROUP } from "./approvals";
import { ContextChip, ContextItem, ContextStore, contextBlocks, pickContext } from "./context";
import { FolderChoice, folderOf } from "./folder";
import { linkTarget, openLink } from "./links";
import { PickerView, SessionPickers } from "./pickers";
import { CommandLists, PlanEntry, SlashCommand, planEntries, slashCommands } from "./plan";
import { announceTurnEnd, openSession, pickSession } from "./sessions";

/** Messages the extension posts to the webview. */
type ToWebview =
  | { type: "user"; text: string; attachments?: string[] }
  | { type: "chunk"; kind: "message" | "thought" | "user"; text: string }
  | { type: "tool"; id: string; title?: string; kind?: string; status?: string; output?: string; files?: string[] }
  | { type: "turnEnd"; stopReason: string }
  | { type: "notice"; level: "info" | "error"; text: string }
  | { type: "busy"; busy: boolean }
  | { type: "pickers"; pickers: PickerView[] }
  | { type: "reset" }
  | ApprovalToWebview
  | { type: "context"; items: ContextChip[] }
  | { type: "contextPicked"; picked: boolean }
  | { type: "focusInput" }
  | { type: "plan"; entries: PlanEntry[] }
  | { type: "commands"; commands: SlashCommand[] }
  | { type: "showPlan" };

/** Messages the webview posts to the extension. */
type FromWebview =
  | { type: "ready" }
  | { type: "prompt"; text: string }
  | { type: "cancel" }
  | { type: "newSession" }
  | ApprovalFromWebview
  | { type: "pickContext" }
  | { type: "removeContext"; id: string }
  | { type: "openFile"; path?: unknown; line?: unknown; col?: unknown; endLine?: unknown }
  | { type: "pick"; id: string; value: string }
  | { type: "cycleMode" };

/** The chat block each kind of message chunk goes to. */
const CHUNK_KINDS = {
  user_message_chunk: "user",
  agent_message_chunk: "message",
  agent_thought_chunk: "thought",
} as const;

/** A running `crumb acp` and what it advertised. */
export interface AgentStarted {
  connection: AgentConnection;
  info: InitializeResult;
}

/** Handlers for a session that runs beside the chat, such as an inline ask. */
export interface SideHandlers {
  update(update: SessionUpdate): void;
  requestPermission(request: PermissionRequest): Promise<PermissionAnswer>;
}

/** `session/new` `_meta` key for a session whose every edit asks first. */
const ASK_EVERY_TIME = "com.elixpo.crumb/ask-every-time";

/** A session of its own on the chat's `crumb acp`, from `beginSideSession`. */
export interface SideSession {
  sessionId: string;
  connection: AgentConnection;
  /** Closes the session and lets the chat send again. */
  end(): void;
}

/** Tool output kept for the view; the agent's own context is not limited. */
const MAX_TOOL_OUTPUT = 20_000;
/** Messages held while the view is not showing yet. */
const MAX_QUEUED = 5_000;

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable, SessionSource {
  static readonly viewType = "crumb.chat";

  private view?: vscode.WebviewView;
  private ready = false;
  private queued: ToWebview[] = [];
  private connection?: AgentConnection;
  private starting?: Promise<AgentConnection>;
  private sessionId?: string;
  /** The folder the current session belongs to. */
  private sessionCwd?: string;
  private busy = false;
  /** Sessions beside the chat's own, by id. */
  private readonly side = new Map<string, SideHandlers>();
  /** Whether a side session holds the agent; `crumb acp` runs one turn at a time. */
  private sideBusy = false;
  readonly approvals = new Approvals({
    post: (message) => this.post(message),
    visible: () => this.view?.visible === true,
    show: () => void vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`),
  });
  /** Selections and files attached to the next prompt. */
  readonly attachments = new ContextStore();
  private readonly pickers = new SessionPickers();
  private readonly folders: FolderChoice;
  private readonly commandLists = new CommandLists();
  /** `agentCapabilities._meta` of the running crumb. */
  private agentMeta: Record<string, unknown> = {};
  private readonly sessionChanged = new vscode.EventEmitter<void>();
  /** Fires when the session starts, ends a turn, or goes away. */
  readonly onDidChangeSession = this.sessionChanged.event;
  private readonly agentChanged = new vscode.EventEmitter<AgentStarted | undefined>();
  private readonly agentNotified = new vscode.EventEmitter<{ method: string; params: unknown }>();
  /** Fires when `crumb acp` has started (with its initialize result) and when it goes away. */
  readonly onDidChangeAgent = this.agentChanged.event;
  /** Crumb's `_`-prefixed notifications. */
  readonly onAgentNotification = this.agentNotified.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
  ) {
    this.folders = new FolderChoice(context.workspaceState);
    this.attachments.onDidChange(() => this.post({ type: "context", items: this.attachments.chips() }));
  }

  /** Shows the view and puts the cursor in the message box. */
  async reveal(): Promise<void> {
    await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    this.post({ type: "focusInput" });
  }

  /**
   * Starts a session of its own on the chat's `crumb acp`, for a turn the
   * chat does not show. Crumb runs one turn at a time per process, so this
   * fails while the chat is answering, and the chat waits for `end`. It runs
   * in the workspace folder that holds `file`, when one does.
   */
  async beginSideSession(handlers: SideHandlers, file?: vscode.Uri): Promise<SideSession> {
    if (this.busy) {
      throw new Error("Crumb is answering in the chat. Wait for it or stop it, then ask again.");
    }
    if (this.sideBusy) {
      throw new Error("Crumb is already working on an inline ask.");
    }
    this.sideBusy = true;
    try {
      const connection = await this.agent();
      // The caller limits which files may change, so it must see every edit.
      if (this.agentMeta[ASK_EVERY_TIME] !== true) {
        throw new Error("Update Crumb to use inline ask: this version cannot keep edits to the selected file.");
      }
      const cwd = (file && folderOf(file)) ?? this.folders.current();
      const { sessionId } = await connection.newSession(cwd, { [ASK_EVERY_TIME]: true });
      this.side.set(sessionId, handlers);
      let ended = false;
      return {
        sessionId,
        connection,
        end: () => {
          if (ended) {
            return;
          }
          ended = true;
          this.side.delete(sessionId);
          this.sideBusy = false;
          if (!connection.isClosed) {
            connection.closeSession(sessionId).catch((error: unknown) => this.log.appendLine(describe(error)));
          }
        },
      };
    } catch (error) {
      this.sideBusy = false;
      throw error;
    }
  }

  /** Shows a side session's answer in the chat. It is not part of the chat's session. */
  showSideAnswer(heading: string, answer: string): void {
    this.post({ type: "user", text: heading });
    this.post({ type: "chunk", kind: "message", text: answer });
    this.post({ type: "turnEnd", stopReason: "end_turn" });
    void this.reveal();
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.ready = false;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.webview.html = this.html(view.webview, media);
    view.webview.onDidReceiveMessage((message: FromWebview) => this.receive(message));
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
      this.approvals.cancelAll(CHAT_GROUP);
    });
  }

  newSession(): void {
    if (this.busy) {
      this.cancel();
      this.post({ type: "notice", level: "info", text: "Stopping the current turn. Start a new session once it ends." });
      return;
    }
    const previous = this.sessionId;
    this.sessionId = undefined;
    this.approvals.reset();
    this.sessionCwd = undefined;
    this.post({ type: "reset" });
    this.resetPickers();
    this.sessionChanged.fire();
    if (previous && this.connection && !this.connection.isClosed) {
      this.connection.closeSession(previous).catch((error: unknown) => this.log.appendLine(describe(error)));
    }
  }

  /** Continues an earlier session, showing its conversation when Crumb can replay it. */
  async resumeSession(): Promise<void> {
    if (this.busy) {
      void vscode.window.showInformationMessage("Crumb is running a turn. Stop it or wait for it to end first.");
      return;
    }
    const cwd = await this.folders.choose();
    let picked: SessionInfo | undefined;
    try {
      picked = await pickSession(await this.agent(), cwd, this.sessionId);
    } catch (error) {
      this.post({ type: "notice", level: "error", text: withHint(describe(error)) });
      return;
    }
    if (picked) {
      await this.openSessionById(picked.sessionId, cwd);
    }
  }

  /**
   * Opens a session by id in `cwd`, from the picker or a `vscode://` link.
   * `cwd` must be a workspace folder the caller has checked.
   */
  async openSessionById(sessionId: string, cwd: string): Promise<void> {
    void vscode.commands.executeCommand("crumb.chat.focus");
    if (this.busy) {
      void vscode.window.showInformationMessage("Crumb is running a turn. Stop it or wait for it to end first.");
      return;
    }
    if (sessionId === this.sessionId && cwd === this.sessionCwd) {
      return;
    }
    try {
      const agent = await this.agent();
      if (this.busy) {
        return;
      }
      const previous = this.sessionId;
      // Replayed messages are for the new session, so take it first.
      this.sessionId = sessionId;
      this.sessionCwd = cwd;
      this.approvals.reset();
      this.post({ type: "reset" });
      this.resetPickers();
      this.setBusy(true);
      if (previous && previous !== sessionId) {
        await agent.closeSession(previous).catch((error: unknown) => this.log.appendLine(describe(error)));
      }
      const opened = await openSession(agent, sessionId, cwd);
      // The resumed session's own mode, model and effort, and its checkpoints.
      this.resetPickers(opened.setup);
      this.sessionChanged.fire();
      if (!opened.replayed) {
        const text = "Resumed the session. This crumb cannot show earlier messages; update Crumb to see them.";
        this.post({ type: "notice", level: "info", text });
      }
    } catch (error) {
      this.sessionId = undefined;
      this.sessionCwd = undefined;
      this.post({ type: "notice", level: "error", text: withHint(describe(error)) });
    } finally {
      this.setBusy(false);
    }
  }

  /** Whether the chat is on screen. */
  get visible(): boolean {
    return this.view?.visible ?? false;
  }

  /**
   * Closes the session here and continues it with `crumb --resume <id>` in
   * an integrated terminal in the session's folder.
   */
  async continueInTerminal(): Promise<void> {
    const sessionId = this.sessionId;
    if (!sessionId) {
      void vscode.window.showInformationMessage(
        "There is no session to continue yet. Send a message or resume a session first.",
      );
      return;
    }
    if (this.busy) {
      void vscode.window.showInformationMessage("Crumb is running a turn. Stop it or wait for it to end first.");
      return;
    }
    const cwd = this.sessionCwd ?? this.folders.current();
    this.sessionId = undefined;
    this.sessionCwd = undefined;
    this.approvals.reset();
    this.post({ type: "reset" });
    this.resetPickers();
    this.sessionChanged.fire();
    this.post({ type: "notice", level: "info", text: `Session ${sessionId} continues in the terminal.` });
    // Close it here first so the terminal is the only place it runs.
    if (this.connection && !this.connection.isClosed) {
      await this.connection.closeSession(sessionId).catch((error: unknown) => this.log.appendLine(describe(error)));
    }
    const terminal = vscode.window.createTerminal({
      name: "Crumb",
      cwd,
      shellPath: crumbCommand(),
      shellArgs: ["--resume", sessionId],
    });
    terminal.show();
  }

  cancel(): void {
    // Crumb drops its waiting approvals on cancel; close their cards too.
    this.approvals.cancelAll(CHAT_GROUP);
    if (this.busy && this.sessionId && this.connection && !this.connection.isClosed) {
      this.connection.cancel(this.sessionId);
    }
  }

  /** Crumb: Select Workspace Folder. A session in another folder is closed. */
  async selectFolder(): Promise<void> {
    if (this.busy) {
      void vscode.window.showInformationMessage("Crumb is running a turn. Stop it or wait for it to end first.");
      return;
    }
    const picked = await this.folders.pick();
    if (picked && this.sessionId && picked !== this.sessionCwd && !this.busy) {
      this.newSession();
    }
  }

  /** Shows the chat with its task list open. */
  showTasks(): void {
    void vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`).then(() => this.post({ type: "showPlan" }));
  }

  signIn(): void {
    const terminal = vscode.window.createTerminal({
      name: "Crumb sign-in",
      shellPath: crumbCommand(),
      shellArgs: ["auth", "login"],
    });
    terminal.show();
  }

  /** Crumb: Cycle Mode, and Shift+Tab in the message box. */
  cycleMode(): void {
    const next = this.pickers.nextMode();
    if (next) {
      void this.pick(next.id, next.value);
    } else if (!this.sessionId) {
      void vscode.window.showInformationMessage("Crumb offers its modes once a session starts. Send a message first.");
    }
  }

  /** Sends a picker choice to Crumb, then shows what Crumb answered. */
  private async pick(id: string, value: string): Promise<void> {
    const sessionId = this.sessionId;
    const connection = this.connection;
    if (sessionId && connection && !connection.isClosed) {
      try {
        await this.pickers.choose(connection, sessionId, id, value);
      } catch (error) {
        this.post({ type: "notice", level: "error", text: describe(error) });
      }
    }
    if (sessionId === this.sessionId) {
      this.showPickers();
    }
  }

  /** Takes a new session's pickers, or clears them without one. */
  private resetPickers(setup?: SessionSetup): void {
    this.pickers.reset(setup);
    this.showPickers();
  }

  private showPickers(): void {
    this.post({ type: "pickers", pickers: this.pickers.view() });
  }

  /** Starts `crumb acp` if it is not running. */
  connect(): Promise<AgentConnection> {
    return this.agent();
  }

  dispose(): void {
    this.approvals.dispose();
    this.attachments.dispose();
    this.connection?.dispose();
    this.connection = undefined;
    this.sessionChanged.dispose();
    this.agentChanged.dispose();
    this.agentNotified.dispose();
  }

  currentSession(): CurrentSession | undefined {
    if (!this.connection || this.connection.isClosed || !this.sessionId) {
      return undefined;
    }
    return { agent: this.connection, sessionId: this.sessionId, meta: this.agentMeta, busy: this.busy };
  }

  private receive(message: FromWebview): void {
    switch (message.type) {
      case "ready":
        this.ready = true;
        for (const queued of this.queued.splice(0)) {
          void this.view?.webview.postMessage(queued);
        }
        this.post({ type: "busy", busy: this.busy });
        this.post({ type: "context", items: this.attachments.chips() });
        this.showPickers();
        break;
      case "prompt":
        void this.prompt(message.text);
        break;
      case "cancel":
        this.cancel();
        break;
      case "newSession":
        this.newSession();
        break;
      case "approve":
      case "reviewDiff":
      case "viewDiff":
        this.approvals.receive(message);
        break;
      case "pickContext":
        void this.pickContext();
        break;
      case "removeContext":
        this.attachments.remove(String(message.id));
        break;
      case "openFile": {
        const target = linkTarget(message);
        if (target) {
          openLink(target, this.sessionCwd ?? this.folders.current()).catch((error: unknown) => this.log.appendLine(describe(error)));
        }
        break;
      }
      case "pick":
        void this.pick(message.id, message.value);
        break;
      case "cycleMode":
        this.cycleMode();
        break;
    }
  }

  private post(message: ToWebview): void {
    if (this.view && this.ready) {
      void this.view.webview.postMessage(message);
    } else if (this.queued.length < MAX_QUEUED) {
      this.queued.push(message);
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.post({ type: "busy", busy });
  }

  private async pickContext(): Promise<void> {
    const item = await pickContext();
    if (typeof item === "string") {
      void vscode.window.showWarningMessage(item);
    } else if (item) {
      this.attachments.add(item);
    }
    this.post({ type: "contextPicked", picked: typeof item === "object" });
    await this.reveal();
  }

  private async prompt(raw: string): Promise<void> {
    const text = raw.trim();
    if (this.busy || (!text && this.attachments.isEmpty)) {
      return;
    }
    if (this.sideBusy) {
      this.post({ type: "user", text });
      this.post({
        type: "notice",
        level: "info",
        text: "Crumb is working on an inline ask. Wait for it or cancel it, then send again.",
      });
      return;
    }
    this.setBusy(true);
    const items: ContextItem[] = this.attachments.take();
    this.post({ type: "user", text, attachments: items.length ? items.map((item) => item.label) : undefined });
    let sent = false;
    try {
      const blocks = [...(text ? [{ type: "text" as const, text }] : []), ...(await contextBlocks(items))];
      const chosen = this.sessionId ? undefined : await this.folders.choose();
      const agent = await this.agent();
      if (!this.sessionId) {
        const cwd = chosen ?? this.folders.current();
        const created = await agent.newSession(cwd);
        this.sessionId = created.sessionId;
        this.sessionCwd = cwd;
        this.resetPickers(created);
        this.post({ type: "plan", entries: [] });
        this.post({ type: "commands", commands: this.commandLists.get(this.sessionId) });
      }
      sent = true;
      const stopReason = await agent.prompt(this.sessionId, blocks);
      this.post({ type: "turnEnd", stopReason });
      announceTurnEnd(this.view?.visible === true, stopReason);
    } catch (error) {
      if (!sent) {
        this.attachments.restore(items);
      }
      this.post({ type: "notice", level: "error", text: withHint(describe(error)) });
      announceTurnEnd(this.view?.visible === true, describe(error), true);
    } finally {
      this.approvals.cancelAll(CHAT_GROUP);
      this.setBusy(false);
      this.sessionChanged.fire();
    }
  }

  /** The running agent, started on first use. */
  private agent(): Promise<AgentConnection> {
    if (this.connection && !this.connection.isClosed) {
      return Promise.resolve(this.connection);
    }
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = undefined;
      });
    }
    return this.starting;
  }

  private async start(): Promise<AgentConnection> {
    const command = crumbCommand();
    this.log.appendLine(`Starting ${command} acp`);
    const connection: AgentConnection = new AgentConnection(command, this.folders.current(), {
      update: (sessionId, update) => {
        const side = this.side.get(sessionId);
        if (side) {
          side.update(update);
        } else {
          this.update(sessionId, update);
        }
      },
      requestPermission: (request) => {
        if (request.sessionId === this.sessionId) {
          return this.approvals.ask(request);
        }
        return this.side.get(request.sessionId)?.requestPermission(request) ?? Promise.resolve(undefined);
      },
      log: (line) => this.log.appendLine(line),
      exited: (reason) => this.exited(connection, reason),
      extensionNotification: (method, params) => this.agentNotified.fire({ method, params }),
    });
    this.connection = connection;
    try {
      const version = String(this.context.extension.packageJSON.version ?? "0.0.0");
      const info = await connection.initialize(version);
      this.agentMeta = info.agentCapabilities?._meta ?? {};
      this.log.appendLine(`Connected to ${info.agentInfo?.title ?? "Crumb"} ${info.agentInfo?.version ?? ""}`.trim());
      this.agentChanged.fire({ connection, info });
      return connection;
    } catch (error) {
      connection.dispose();
      if (connection.notFound) {
        void offerInstall();
      }
      throw error;
    }
  }

  private exited(connection: AgentConnection, reason: string): void {
    this.log.appendLine(reason);
    if (connection !== this.connection) {
      return;
    }
    this.connection = undefined;
    this.sessionId = undefined;
    this.approvals.cancelAll();
    this.resetPickers();
    this.commandLists.clear();
    this.post({ type: "commands", commands: [] });
    this.sessionChanged.fire();
    this.agentChanged.fire(undefined);
    this.sessionCwd = undefined;
    // A failed start is reported by the prompt that tried it.
    if (this.busy) {
      return;
    }
    this.post({ type: "notice", level: "error", text: `${reason} Send a message to start it again.` });
  }

  private update(sessionId: string, update: SessionUpdate): void {
    if (update.sessionUpdate === "available_commands_update") {
      // This can arrive before session/new answers, so keep it by session.
      const commands = slashCommands(update);
      this.commandLists.set(sessionId, commands);
      if (sessionId === this.sessionId) {
        this.post({ type: "commands", commands });
      }
      return;
    }
    if (sessionId !== this.sessionId) {
      return;
    }
    if (this.pickers.apply(update)) {
      this.showPickers();
      return;
    }
    switch (update.sessionUpdate) {
      case "user_message_chunk":
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const text = (update.content as TextContent | undefined)?.text;
        if (text) {
          const kind = CHUNK_KINDS[update.sessionUpdate as keyof typeof CHUNK_KINDS];
          this.post({ type: "chunk", kind, text });
        }
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        if (!update.toolCallId) {
          break;
        }
        const content = Array.isArray(update.content) ? update.content : undefined;
        const files = [
          ...(update.locations ?? []).map((location) => location.path),
          ...(content ?? []).flatMap((block) => (block.type === "diff" && block.path ? [block.path] : [])),
        ];
        this.post({
          type: "tool",
          id: update.toolCallId,
          title: update.title,
          kind: update.kind,
          status: update.status,
          output: content ? toolOutput(content) : undefined,
          files: files.length ? [...new Set(files)] : undefined,
        });
        this.approvals.toolUpdate(update);
        break;
      }
      case "plan":
        this.post({ type: "plan", entries: planEntries(update) });
        break;
      default:
        break;
    }
  }

  private html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = makeNonce();
    const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.js"));
    const markdown = webview.asWebviewUri(vscode.Uri.joinPath(media, "markdown.js"));
    const links = webview.asWebviewUri(vscode.Uri.joinPath(media, "links.js"));
    const pickers = webview.asWebviewUri(vscode.Uri.joinPath(media, "pickers.js"));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.css"));
    const approvalScript = webview.asWebviewUri(vscode.Uri.joinPath(media, "approvals.js"));
    const approvalStyle = webview.asWebviewUri(vscode.Uri.joinPath(media, "approvals.css"));
    const planScript = webview.asWebviewUri(vscode.Uri.joinPath(media, "plan.js"));
    const commandsScript = webview.asWebviewUri(vscode.Uri.joinPath(media, "commands.js"));
    const planStyle = webview.asWebviewUri(vscode.Uri.joinPath(media, "plan.css"));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<link rel="stylesheet" href="${approvalStyle}">
<link rel="stylesheet" href="${planStyle}">
<title>Crumb</title>
</head>
<body>
<main id="log" aria-live="polite"></main>
<form id="composer">
<textarea id="input" rows="3" placeholder="Ask Crumb… (@ to attach, Enter to send, Shift+Enter for a new line)" aria-label="Message"></textarea>
<div class="actions">
<div id="pickers" hidden></div>
<button type="button" id="stop" hidden>Stop</button>
<button type="submit" id="send">Send</button>
</div>
</form>
<script nonce="${nonce}" src="${links}"></script>
<script nonce="${nonce}" src="${markdown}"></script>
<script nonce="${nonce}" src="${pickers}"></script>
<script nonce="${nonce}" src="${script}"></script>
<script nonce="${nonce}" src="${approvalScript}"></script>
<script nonce="${nonce}" src="${planScript}"></script>
<script nonce="${nonce}" src="${commandsScript}"></script>
</body>
</html>`;
  }
}

function toolOutput(content: ToolCallContent[]): string {
  const parts = content.flatMap((block) => {
    if (block.type === "content" && block.content?.text) {
      return [block.content.text];
    }
    if (block.type === "diff" && block.path) {
      return [`Edited ${block.path}`];
    }
    return [];
  });
  const text = parts.join("\n");
  return text.length > MAX_TOOL_OUTPUT ? `${text.slice(0, MAX_TOOL_OUTPUT)}\n… (cut)` : text;
}

/** The `crumb` executable from the setting, else from PATH. */
async function offerInstall(): Promise<void> {
  const install = "Install Instructions";
  const settings = "Set Path";
  const choice = await vscode.window.showErrorMessage("Crumb was not found on this machine.", install, settings);
  if (choice === install) {
    await vscode.env.openExternal(vscode.Uri.parse("https://crumb.elixpo.com/docs/getting-started"));
  } else if (choice === settings) {
    await vscode.commands.executeCommand("workbench.action.openSettings", "crumb.path");
  }
}

export function crumbCommand(): string {
  const configured = vscode.workspace.getConfiguration("crumb").get<string>("path", "").trim();
  if (!configured) {
    return "crumb";
  }
  return configured.replace(/^~(?=$|[\\/])/, os.homedir());
}

export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function withHint(message: string): string {
  return /sign in|log ?in|auth|credential|api key|unauthori[sz]ed/i.test(message)
    ? `${message}\nRun "Crumb: Sign In" from the Command Palette to connect your account.`
    : message;
}

function makeNonce(): string {
  const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let nonce = "";
  for (let index = 0; index < 32; index++) {
    nonce += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return nonce;
}
