// The Crumb chat sidebar: a webview that talks to one `crumb acp` process.

import { randomBytes } from "crypto";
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
  STEP_DESCRIPTION,
  TextContent,
  ToolCallContent,
  nextPromptOf,
} from "./acpClient";
import { ApprovalFromWebview, ApprovalToWebview, Approvals, CHAT_GROUP } from "./approvals";
import {
  ContextChip,
  ContextItem,
  ContextStore,
  contextBlocks,
  displayPath,
  editorFile,
  fileItem,
  imagePreview,
  pickContext,
  selectionItem,
  activeEditor,
  suggestableFiles,
} from "./context";
import { FileSuggestion, rankFiles, toSuggestion } from "./fileSuggest";
import { canSend, messageText } from "./compose";
import { openFileNote, replayedUserMessage } from "./openFile";
import { attachMenu, mcpResources, recentFiles } from "./attach";
import { Answer, Question as AskedQuestion, QuestionRequest, toReply } from "./ask";
import { screenshot } from "./capture";
import { ACTIONS, expandPrompt, parseSlash, PROMPTS } from "./slash";
import { AuthState, authState, runAuth } from "./auth";
import {
  AgentBrief,
  BACKGROUND,
  CHANGED,
  RUNNING,
  STOP,
  canMoveToBackground,
  describeItem,
  toolAgents,
  isActive,
  parseSnapshot,
  runningMethods,
  stoppedNotes,
} from "./running";
import { FolderChoice, folderOf } from "./folder";
import { linkTarget, openLink } from "./links";
import { MemoryListing, MemoryMapMessage, listMemory, runMemoryAction } from "./memoryMap";
import { PickerView, SessionPickers } from "./pickers";
import { CommandLists, PlanEntry, SlashCommand, planEntries, slashCommands } from "./plan";
import { announceTurnEnd, latestSession, openSession, pickSession } from "./sessions";
import { canEditHistory, HistoryFolder, loadHistory, workspacePaths } from "./history";
import { AgentReport, AgentTurns, StartedAgent, delegationEvent, runningStatus, withDelegated } from "./delegation";
import { RETRY_NOW, RetryNotice, retryNotice } from "./providerRetry";
import { BranchMenu, branchMenu, droppedMessages, restoredSummary } from "./branching";
import { loadTranscript, Saved, saveFeedback, saveTranscript, stillCurrent, suggestNext } from "./transcripts";
import {
  BUSY_WAITING_TEXT,
  Recovery,
  RestartBudget,
  SessionRecord,
  isContinue,
  recoveryFor,
  restartWithBackoff,
  retryWhileBusy,
  routeMessage,
} from "./recovery";

/** Messages the extension posts to the webview. */
type ToWebview =
  | {
      type: "user";
      text: string;
      id?: number;
      at?: number;
      attachments?: { label: string; preview?: string }[];
      /** Sent into the running turn; shown as waiting until Crumb's next step. */
      steered?: boolean;
    }
  | { type: "settings"; showSteps: "all" | "collapsed" }
  | { type: "truncate"; id: number }
  /** Which items a sent message's rewind and fork menu offers. */
  | ({ type: "branching" } & BranchMenu)
  /** Puts text in the message box, replacing what is there, and focuses it. */
  | { type: "fill"; text: string }
  | {
      type: "chunk";
      kind: "message" | "thought" | "user";
      text: string;
      id?: number;
      /** Files attached to a replayed user message. */
      attachments?: { label: string }[];
    }
  | {
      type: "tool";
      id: string;
      title?: string;
      kind?: string;
      status?: string;
      detail?: string;
      /** What the step is for, in the model's words. */
      description?: string;
      output?: string;
      /** The whole output's line count, when `output` is a saved preview. */
      lines?: number;
      files?: string[];
      diffs?: { path: string; oldText?: string; newText: string }[];
      /** Helper agents this call started. */
      agents?: AgentBrief[];
    }
  | { type: "auth"; state: AuthState | "checking"; detail?: string }
  | { type: "usage"; used: number; size: number; cache?: unknown }
  | { type: "queue"; items: { id: number; text: string }[] }
  | { type: "running"; items: RunningCard[] }
  | ({ type: "memory" } & MemoryListing)
  | { type: "openPanel"; name: "running" | "memory" }
  | ({ type: "confirm" } & Question)
  | { type: "history"; folders: HistoryFolder[]; canEdit: boolean }
  | { type: "openHistory" }
  | { type: "title"; text: string }
  | { type: "pinned"; pinned: boolean }
  | { type: "ask"; askId: number; tabs: AskedQuestion[] }
  | { type: "askClose"; askId: number }
  | { type: "welcome"; firstTime: boolean }
  | { type: "contextInfo"; info: object }
  | { type: "tools"; tools: ToolChoice[]; note?: string }
  | { type: "revised" }
  | { type: "suggest"; text: string }
  | { type: "vote"; id: number; rating: Rating }
  | { type: "turnEnd"; stopReason: string; at?: number }
  | { type: "turnMeta"; id: number; model?: string; cost?: number; unit: string }
  | { type: "notice"; level: "info" | "error"; text: string }
  /** Crumb waits to retry the model; not kept in the transcript. */
  | ({ type: "retrying"; at: number } & RetryNotice)
  /** `/compact` started; `compacted` replaces it with the result. */
  | { type: "compacting" }
  | { type: "compacted"; text: string; before?: number; after?: number; summary?: string }
  /** The slim banner after a session came back; `continue` is offered for a cut-off turn. */
  | { type: "recovered"; text: string; interrupted: boolean }
  | { type: "recoveredClear" }
  | { type: "busy"; busy: boolean }
  | { type: "agentStarted"; agent: StartedAgent }
  | { type: "agentReport"; report: AgentReport }
  | { type: "agentTurn"; reason: string }
  | { type: "pickers"; pickers: PickerView[]; hidden: string[] }
  | { type: "reset" }
  | ApprovalToWebview
  | { type: "context"; items: ContextChip[] }
  /** The file in the active editor, for the composer's chip; neither field when there is none. */
  | { type: "activeFile"; name?: string; path?: string; selection?: number }
  | { type: "contextPicked"; picked: boolean }
  /** The `@` popup's rows for the request with the same `id`. */
  | { type: "fileSuggestions"; id: number; items: FileSuggestion[] }
  /** The welcome screen's "Resume last session"; no `show` hides it. */
  | { type: "lastSession"; show: boolean; title?: string }
  | { type: "focusInput" }
  | { type: "plan"; entries: PlanEntry[] }
  | { type: "commands"; commands: SlashCommand[] }
  | { type: "showPlan" };

/** Messages the webview posts to the extension. */
type FromWebview =
  | { type: "ready" }
  | { type: "prompt"; text: string }
  | { type: "cancel" }
  | { type: "leave" }
  | { type: "back" }
  | { type: "answered"; askId: number; answers: Answer[] | null }
  | { type: "renameChat"; title: string }
  | { type: "pinChat" }
  | { type: "manageModels" }
  | { type: "newSession" }
  | { type: "recovery"; action: "continue" | "new" | "dismiss" }
  | ApprovalFromWebview
  | { type: "pickContext" }
  | { type: "removeContext"; id: string }
  | { type: "toggleActiveFile" }
  | { type: "fileSuggest"; query: string; id: number }
  | { type: "attachSuggested"; path: string }
  | { type: "resumeLast" }
  | { type: "openFile"; path?: unknown; line?: unknown; col?: unknown; endLine?: unknown }
  | { type: "pick"; id: string; value: string }
  | { type: "cycleMode" }
  | { type: "followUp"; text: string; how: "steer" | "queue" | "now" }
  | { type: "retry"; id: number; text: string }
  | { type: "vote"; id: number; rating: Rating }
  | { type: "edit"; id: number; text: string }
  | { type: "rewind"; id: number; text: string; code?: boolean }
  | { type: "fork"; id: number }
  | { type: "queue"; action: "now" | "remove"; id: number }
  | { type: "attach" }
  | { type: "image"; data: string; mimeType: string }
  | { type: "auth"; action: "browser" | "terminal" | "skip" | "check" | "install" | "path" }
  | { type: "panel"; name: "running" | "memory" }
  | { type: "stopItem"; id: string }
  | { type: "backgroundItem"; id: string }
  | { type: "openItem"; id: string }
  | MemoryMapMessage
  | { type: "contextInfo" }
  | { type: "compact" }
  | { type: "retryNow" }
  | { type: "retryPrompt" }
  | { type: "openImage"; src: string }
  | { type: "confirmed"; allow: boolean }
  | { type: "tools"; disabled?: string[] }
  | { type: "history"; action: HistoryAction; folder?: string; id?: string; title?: string };

interface ToolChoice {
  name: string;
  description: string;
  enabled: boolean;
}

type HistoryAction = "list" | "open" | "rename" | "archive" | "restore";

/** One configuration value shown on the customizations page. */
export interface ConfigRow {
  group: string;
  name: string;
  value: string;
  /** A session setting that can be changed from the page. */
  setting?: string;
}

/** One running item, as the webview draws it. */
interface RunningCard {
  id: string;
  name: string;
  kind: string;
  status: string;
  activity: string;
  meta: string;
  active: boolean;
  elapsedMs: number;
  tokens?: number;
  title?: string;
  brief?: string;
  model?: string;
  /** A foreground command the user can move to the background. */
  backgroundable?: boolean;
}

const SKIP_SIGN_IN = "crumb.skipSignIn";
const WELCOMED = "crumb.welcomed";
/** Tools the user switched off in this workspace. */
const DISABLED_TOOLS = "crumb.disabledTools";
/** The permission level last picked in this workspace, set again on every session. */
const PERMISSION_LEVEL = "crumb.permissionLevel";
/** Picked levels that come back by themselves. Unrestricted turns the sandbox off, so it is picked again each time. */
const KEPT_LEVELS = new Set(["always-ask", "sensitive-only", "auto"]);
/** Models the user keeps out of the picker. */
const HIDDEN_MODELS = "crumb.hiddenModels";
/** Chats the user pinned, by session id; listed first in history. */
const PINNED_CHATS = "crumb.pinnedChats";
const TOOLS_CAPABILITY = "com.elixpo.crumb/tools";
const MAX_IMAGE_BASE64 = 14_000_000;
const IN_EDITOR = "<p>The chat is open in an editor tab. Close that tab to bring it back.</p>";

export const PANEL_TYPE = "crumb.chatPanel";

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

type Rating = "up" | "down" | "none";

interface SessionReport {
  model?: string | null;
  cost?: number | null;
}

/** What the user confirms before Crumb may do more without asking. */
interface Question {
  title: string;
  body: string;
  points: string[];
  action: string;
  danger: boolean;
}

const THIS_SESSION = "Applies to this session only.";
const UNRESTRICTED: Question = {
  title: "Turn on Unrestricted?",
  body: "Crumb will run commands and change files without asking, with the sandbox off.",
  points: [
    "It can read and write everything your account can.",
    "Risky or destructive commands are not held for approval.",
    "Posting for you, such as a pull request or comment, still asks.",
    THIS_SESSION,
  ],
  action: "Turn On Unrestricted",
  danger: true,
};
const RISKY_ONLY: Question = {
  title: "Ask only if risky?",
  body: "Crumb will write files and run commands on its own.",
  points: ["It asks only before risky actions.", THIS_SESSION],
  action: "Ask Only If Risky",
  danger: false,
};
const AUTO: Question = {
  title: "Switch to Auto?",
  body: "Crumb will check actions that would need your approval with fixed rules and a reviewer model, and run the ones it clears.",
  points: [
    "Pushes, publishing, credentials, mass deletes and anything outside the workspace always ask.",
    "If the reviewer is unsure, fails or times out, it asks you.",
    "Every decision is logged; see /permissions auto log in the terminal.",
    THIS_SESSION,
  ],
  action: "Switch to Auto",
  danger: false,
};
const SANDBOX_OFF: Question = {
  title: "Turn the sandbox off?",
  body: "Commands will no longer be confined to the workspace.",
  points: ["They can read and write everything your account can.", THIS_SESSION],
  action: "Turn Sandbox Off",
  danger: true,
};

export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable, SessionSource {
  static readonly viewType = "crumb.chat";

  private view?: vscode.WebviewView;
  /** The chat moved into an editor tab; it wins over the side bar. */
  private panel?: vscode.WebviewPanel;
  private confirming?: (allow: boolean) => void;
  /** The conversation so far, replayed when the chat moves. */
  private transcript: ToWebview[] = [];
  private nextMessage = 1;
  private asked = 0;
  private openAsk?: { askId: number; tabs: AskedQuestion[]; resolve: (answers: Answer[] | null) => void };
  private chatName?: { id: string; text: string };
  /** Transcript writes run one after another. */
  private saving: Promise<void> = Promise.resolve();
  /** What Crumb kept of each sent message, and what was attached to it. */
  private readonly sentTexts = new Map<number, string>();
  private readonly sentItems = new Map<number, ContextItem[]>();
  private followUps: { id: number; text: string; attached?: ContextItem[] }[] = [];
  private nextFollowUp = 1;
  private creating?: Promise<void>;
  /** Bumped when the session is dropped, so a late `session/new` is discarded. */
  private generation = 0;
  private usage?: { used: number; size: number; cache?: unknown };
  private canSendImages = false;
  private sendNext = false;
  /** The next prompt Crumb suggested for the running turn, if any. */
  private nextPrompt: string | undefined;
  private ready = false;
  private queued: ToWebview[] = [];
  private connection?: AgentConnection;
  private starting?: Promise<AgentConnection>;
  private sessionId?: string;
  /** The folder the current session belongs to. */
  private sessionCwd?: string;
  /** The active session, kept so it can come back after a crash. */
  private readonly sessionRecord: SessionRecord;
  /** A session to bring back: after a crash at startup, or after `crumb acp` died. */
  private recovery?: Recovery;
  private readonly restarts = new RestartBudget();
  private restarting = false;
  private disposed = false;
  /** `crumb acp` exited since the current turn started. */
  private agentDied = false;
  /** The startup recovery ran once; later it waits for the next message. */
  private recoveryTried = false;
  /** Closes an open question when its turn ends. */
  private asking?: vscode.CancellationTokenSource;
  private busy = false;
  /** A turn Crumb started itself after a sub-agent reported. */
  private readonly agentTurns = new AgentTurns();
  /** Sub-agents Crumb told about, for the agent map. */
  private readonly delegated = new Map<string, RunningCard>();
  /** The last `_crumb/running` snapshot, before the delegated agents join it. */
  private runningItems: RunningCard[] = [];
  /** Items the user asked to stop; their final status shows once they end. */
  private readonly stopping = new Set<string>();
  /** Sessions beside the chat's own, by id. */
  private readonly side = new Map<string, SideHandlers>();
  /** Whether a side session holds the agent; `crumb acp` runs one turn at a time. */
  private sideBusy = false;
  readonly approvals = new Approvals({
    post: (message) => this.post(message),
    visible: () => this.visible,
    show: () => void this.reveal(),
  });
  /** Selections and files attached to the next prompt. */
  readonly attachments = new ContextStore();
  /** The file in the active editor, which the open-file chip attaches. */
  private activeFile?: vscode.Uri;
  /** Lines selected in the active file's editor; 0 when nothing is. */
  private selectedLines = 0;
  /** The workspace's files for the `@` popup, by relative path, and when they were listed. */
  private suggestCache?: { at: number; files: Promise<Map<string, vscode.Uri>> };
  /** The session "Resume last session" opens. */
  private lastSession?: { sessionId: string; folder: string };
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
    this.sessionRecord = new SessionRecord(
      context.workspaceState,
      context.storageUri ? vscode.Uri.joinPath(context.storageUri, "active-session.json").fsPath : undefined,
    );
    this.attachments.onDidChange(() => this.post({ type: "context", items: this.attachments.chips() }));
    this.activeFile = editorFile(vscode.window.activeTextEditor);
    context.subscriptions.push(
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // Output, git and other views keep the last file; no editor clears it.
        const file = editorFile(editor);
        if (file || !editor) {
          this.activeFile = file;
          this.selectedLines = selectedLineCount(editor);
          this.showActiveFile();
        }
      }),
      vscode.window.onDidChangeTextEditorSelection((event) => {
        if (event.textEditor.document.uri.toString() !== this.activeFile?.toString()) {
          return;
        }
        // Selecting fires often; the chip changes only when the count does.
        const lines = selectedLineCount(event.textEditor);
        if (lines !== this.selectedLines) {
          this.selectedLines = lines;
          this.showActiveFile();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        if (this.connection && !this.connection.isClosed) {
          void this.sendHistory();
        }
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("crumb.chat.showSteps")) {
          this.post(this.settingsMessage());
        }
      }),
    );
  }

  private settingsMessage(): ToWebview {
    const showSteps = vscode.workspace.getConfiguration("crumb").get<string>("chat.showSteps", "all");
    return { type: "settings", showSteps: showSteps === "collapsed" ? "collapsed" : "all" };
  }

  openHistory(): void {
    void this.show().then(() => this.post({ type: "openHistory" }));
  }

  private async sendHistory(): Promise<void> {
    try {
      const agent = await this.agent();
      const pinned = new Set(this.pinnedChats());
      const folders = (await loadHistory(agent, this.agentMeta, this.sessionId)).map((folder) => ({
        ...folder,
        sessions: folder.sessions.map((session) => ({ ...session, pinned: pinned.has(session.id) })),
      }));
      this.post({ type: "history", folders, canEdit: canEditHistory(this.agentMeta) });
    } catch (error) {
      this.notice(withHint(describe(error)), "error");
    }
  }

  private async history(message: Extract<FromWebview, { type: "history" }>): Promise<void> {
    const { action, folder, id, title } = message;
    if (action === "list") {
      await this.sendHistory();
      return;
    }
    // The webview may only name a folder that is open in this window.
    if (!id || !workspacePaths().some((candidate) => candidate.path === folder) || !folder) {
      return;
    }
    if (action === "open") {
      await this.openSessionById(id, folder);
      return;
    }
    try {
      const agent = await this.agent();
      if (action === "rename") {
        const name = await vscode.window.showInputBox({ title: "Rename session", value: title });
        if (!name?.trim()) {
          return;
        }
        await agent.extension("_crumb/session/rename", { cwd: folder, sessionId: id, title: name.trim() });
        this.setName(id, name.trim());
      } else {
        const archived = action === "archive";
        await agent.extension("_crumb/session/archive", { cwd: folder, sessionId: id, archived });
      }
    } catch (error) {
      this.notice(describe(error), "error");
    }
    await this.sendHistory();
  }

  private pinnedChats(): string[] {
    return this.context.globalState.get<string[]>(PINNED_CHATS, []);
  }

  /** Tells the header whether the open chat is pinned. */
  private showPin(): void {
    const id = this.sessionId;
    this.post({ type: "pinned", pinned: id !== undefined && this.pinnedChats().includes(id) });
  }

  private async togglePin(): Promise<void> {
    const id = this.sessionId;
    if (!id) {
      return;
    }
    const pinned = this.pinnedChats();
    const next = pinned.includes(id) ? pinned.filter((other) => other !== id) : [...pinned, id];
    await this.context.globalState.update(PINNED_CHATS, next);
    this.showPin();
  }

  private setName(id: string, text: string): void {
    this.chatName = { id, text };
    this.showName();
  }

  /** A renamed chat's header; otherwise the webview uses the first message. */
  private showName(): void {
    if (this.chatName && this.chatName.id === this.sessionId) {
      this.post({ type: "title", text: this.chatName.text });
    }
  }

  private async loadName(agent: Awaited<ReturnType<ChatViewProvider["agent"]>>, id: string, cwd: string) {
    if (!canEditHistory(this.agentMeta)) {
      return;
    }
    try {
      const listed = (await agent.extension("_crumb/session/list", { cwd })) as {
        sessions?: { sessionId: string; title?: string | null }[];
      };
      const title = listed.sessions?.find((session) => session.sessionId === id)?.title?.trim();
      if (title) {
        this.setName(id, title);
      }
    } catch (error) {
      this.log.appendLine(describe(error));
    }
  }

  private async renameChat(current: string): Promise<void> {
    const sessionId = this.sessionId;
    const cwd = this.root;
    if (!sessionId) {
      return;
    }
    if (!canEditHistory(this.agentMeta)) {
      this.notice("Update Crumb to rename chats.", "error");
      return;
    }
    const name = await vscode.window.showInputBox({ title: "Rename chat", value: current });
    if (!name?.trim()) {
      return;
    }
    try {
      const agent = await this.agent();
      await agent.extension("_crumb/session/rename", { cwd, sessionId, title: name.trim() });
      this.setName(sessionId, name.trim());
    } catch (error) {
      this.notice(describe(error), "error");
    }
  }

  /** What the customizations page shows about this setup. */
  configuration(): ConfigRow[] {
    const session = this.pickers.view().map((view) => ({
      group: "Current session",
      name: view.name,
      value: view.choices.find((choice) => choice.value === view.value)?.name ?? view.value,
      setting: view.id,
    }));
    const usage = this.usage
      ? `${this.usage.used.toLocaleString()} of ${this.usage.size.toLocaleString()} tokens`
      : "Not measured yet";
    const settings = vscode.workspace.getConfiguration("crumb");
    return [
      ...session,
      { group: "Current session", name: "Context used", value: usage },
      { group: "Extension", name: "Crumb executable", value: crumbCommand(), setting: "ext:path" },
      {
        group: "Extension",
        name: "Open on startup",
        value: settings.get<boolean>("openOnStartup") ? "On" : "Off",
        setting: "ext:startup",
      },
      {
        group: "Extension",
        name: "Workspace folder",
        value: this.root,
        setting: (vscode.workspace.workspaceFolders?.length ?? 0) > 1 ? "ext:folder" : undefined,
      },
    ];
  }

  async changeSetting(id: string): Promise<void> {
    const settings = vscode.workspace.getConfiguration("crumb");
    if (id === "ext:path") {
      await vscode.commands.executeCommand("workbench.action.openSettings", "crumb.path");
    } else if (id === "ext:startup") {
      await settings.update("openOnStartup", !settings.get<boolean>("openOnStartup"), vscode.ConfigurationTarget.Global);
    } else if (id === "ext:folder") {
      await this.selectFolder();
    } else {
      await this.choose(id, "");
    }
  }

  /** Opens the session early, so its settings can be listed. */
  prepare(): Promise<void> {
    return this.ensureSession();
  }

  signInWithBrowser(): Promise<void> {
    return this.signInWith("browser");
  }

  async signOut(): Promise<void> {
    if (this.busy || this.sideBusy) {
      void vscode.window.showInformationMessage("Crumb is running a turn. Stop it or wait for it to end first.");
      return;
    }
    const picked = await vscode.window.showWarningMessage(
      "Sign out of Crumb on this computer? The terminal is signed out too.",
      { modal: true },
      "Sign Out",
    );
    if (picked !== "Sign Out") {
      return;
    }
    try {
      const result = await runAuth(crumbCommand(), "logout");
      void vscode.window.showInformationMessage(result);
    } catch (error) {
      void vscode.window.showErrorMessage(describe(error));
      return;
    }
    await this.context.globalState.update(SKIP_SIGN_IN, undefined);
    // The running agent still holds the old credentials.
    const connection = this.connection;
    this.connection = undefined;
    connection?.dispose();
    this.generation++;
    this.sessionId = undefined;
    this.sessionCwd = undefined;
    this.dropRecovery();
    this.sessionRecord.closed();
    this.followUps = [];
    this.approvals.cancelAll();
    this.commandLists.clear();
    this.showQueue();
    this.post({ type: "reset" });
    this.resetPickers();
    this.sessionChanged.fire();
    this.agentChanged.fire(undefined);
    await this.checkAuth();
  }

  /** Shows the view and puts the cursor in the message box. */
  async reveal(): Promise<void> {
    await this.show();
    this.post({ type: "focusInput" });
  }

  /** Moves focus from the chat back to the editor. */
  private leave(): void {
    const editor = vscode.window.activeTextEditor ?? vscode.window.visibleTextEditors[0];
    if (this.panel && editor) {
      void vscode.window.showTextDocument(editor.document, editor.viewColumn);
      return;
    }
    const command = this.panel ? "focusPreviousGroup" : "focusActiveEditorGroup";
    void vscode.commands.executeCommand(`workbench.action.${command}`);
  }

  private async show(): Promise<void> {
    if (this.panel) {
      this.panel.reveal();
    } else {
      await vscode.commands.executeCommand(`${ChatViewProvider.viewType}.focus`);
    }
  }

  /** Moves the chat into an editor tab, and into its own window if asked. */
  async openInEditor(newWindow = false): Promise<void> {
    if (!this.panel) {
      const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
      const panel = vscode.window.createWebviewPanel(PANEL_TYPE, "Crumb", vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [media],
        retainContextWhenHidden: true,
      });
      panel.iconPath = vscode.Uri.joinPath(media, "icon.png");
      this.panel = panel;
      if (this.view) {
        this.view.webview.html = IN_EDITOR;
      }
      this.attach(panel.webview);
      panel.onDidDispose(() => {
        this.panel = undefined;
        this.ready = false;
        this.answerConfirm(false);
        this.approvals.cancelAll(CHAT_GROUP);
        if (this.view) {
          this.attach(this.view.webview);
        }
      });
    }
    this.panel.reveal();
    if (newWindow) {
      await vscode.commands.executeCommand("workbench.action.moveEditorToNewWindow");
    }
  }

  openPanel(name: "running" | "memory"): void {
    void this.show().then(() => this.post({ type: "openPanel", name }));
  }

  /** Sends `text` as a prompt, or queues it while a turn runs. */
  send(text: string): void {
    void this.reveal();
    if (this.busy) {
      this.enqueue(text);
    } else {
      void this.prompt(text);
    }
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
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    view.onDidDispose(() => {
      this.view = undefined;
      if (!this.panel) {
        this.ready = false;
        this.answerConfirm(false);
        this.approvals.cancelAll(CHAT_GROUP);
      }
    });
    if (this.panel) {
      view.webview.html = IN_EDITOR;
    } else {
      this.attach(view.webview);
    }
  }

  private attach(webview: vscode.Webview): void {
    this.ready = false;
    this.answerConfirm(false);
    this.queued = [];
    webview.html = this.html(webview, vscode.Uri.joinPath(this.context.extensionUri, "media"));
    webview.onDidReceiveMessage((message: FromWebview) => this.receive(message));
  }

  private get webview(): vscode.Webview | undefined {
    return this.panel?.webview ?? this.view?.webview;
  }

  /** Shows the sign-in screen until crumb has an account, then opens a session. */
  async checkAuth(detail?: string): Promise<void> {
    let state = await authState(crumbCommand());
    if (state === "signedOut" && this.context.globalState.get(SKIP_SIGN_IN)) {
      state = "ok";
    }
    this.post({ type: "auth", state, detail });
    if (state === "ok") {
      await this.ensureSession();
    }
  }

  private async signInWith(action: Extract<FromWebview, { type: "auth" }>["action"]): Promise<void> {
    switch (action) {
      case "browser":
        try {
          this.post({ type: "auth", state: "checking" });
          await (await this.agent()).authenticate("crumb-browser");
          await this.checkAuth();
        } catch (error) {
          await this.checkAuth(describe(error));
        }
        break;
      case "terminal":
        this.signIn();
        break;
      case "skip":
        await this.context.globalState.update(SKIP_SIGN_IN, true);
        await this.checkAuth();
        break;
      case "check":
        await this.checkAuth();
        break;
      case "install":
        await vscode.env.openExternal(vscode.Uri.parse("https://crumb.elixpo.com/docs/getting-started"));
        break;
      case "path":
        await vscode.commands.executeCommand("workbench.action.openSettings", "crumb.path");
        break;
    }
  }

  /** Opens a session ahead of the first message, so its pickers show. */
  private ensureSession(): Promise<void> {
    if (this.sessionId || this.busy || this.restarting) {
      return Promise.resolve();
    }
    if (this.recovery && !this.recovery.loaded && !this.recoveryTried) {
      this.recoveryTried = true;
      this.creating ??= this.recover().finally(() => (this.creating = undefined));
      return this.creating;
    }
    this.creating ??= this.createSession()
      .catch((error: unknown) => this.post({ type: "notice", level: "error", text: withHint(describe(error)) }))
      .finally(() => (this.creating = undefined));
    return this.creating;
  }

  private async createSession(cwd = this.folders.current()): Promise<void> {
    const generation = this.generation;
    const agent = await this.agent();
    const created = await agent.newSession(cwd);
    if (generation !== this.generation || this.sessionId) {
      await agent.closeSession(created.sessionId);
      return;
    }
    this.sessionId = created.sessionId;
    this.sessionCwd = cwd;
    this.showPin();
    this.sessionRecord.opened(created.sessionId, cwd);
    await this.restoreTools(agent, created.sessionId);
    this.resetPickers(created);
    this.post({ type: "plan", entries: [] });
    this.postCommands();
    this.sessionChanged.fire();
    void this.showLastSession();
  }

  private postCommands(): void {
    const custom = (this.sessionId ? this.commandLists.get(this.sessionId) : undefined) ?? [];
    const names = new Set(custom.map((command) => command.name));
    const builtIn = [
      ...Object.entries(ACTIONS),
      ...Object.entries(PROMPTS).map(([name, template]) => [name, template.description]),
    ]
      .filter(([name]) => !names.has(name))
      .map(([name, description]) => ({ name, description }));
    this.post({ type: "commands", commands: [...custom, ...builtIn] });
  }

  /**
   * Handles a `/` command: true when it ran here, or the request to send
   * instead; false for any other text.
   */
  private slash(text: string): boolean | string {
    const parsed = parseSlash(text);
    const custom = this.sessionId ? this.commandLists.get(this.sessionId) : undefined;
    if (!parsed || custom?.some((command) => command.name === parsed.name)) {
      return false;
    }
    const { name, args } = parsed;
    if (Object.hasOwn(PROMPTS, name)) {
      if (PROMPTS[name].selection && this.attachments.isEmpty) {
        const selection = selectionItem(activeEditor());
        if (typeof selection !== "string") {
          this.attachments.add(selection);
        }
      }
      return expandPrompt(name, args);
    }
    if (!Object.hasOwn(ACTIONS, name)) {
      return false;
    }
    const run = (command: string, ...rest: unknown[]) => vscode.commands.executeCommand(command, ...rest);
    const commands: Record<string, () => unknown> = {
      new: () => this.newSession(),
      clear: () => this.newSession(),
      resume: () => this.openHistory(),
      compact: () => this.compact(args),
      context: () => this.showContext(),
      status: () => this.showStatus(),
      model: () => this.choose("model", args),
      effort: () => this.choose("effort", args),
      mode: () => this.choose("mode", args),
      plan: () => this.choose("mode", "plan"),
      permissions: () => this.choose("permissions", args),
      tools: () => this.choose("tools", args),
      agents: () => this.openPanel("running"),
      tasks: () => this.showTasks(),
      memory: () => this.openPanel("memory"),
      mcp: () => this.attachResource(),
      screenshot: () => this.attachScreenshot(),
      customize: () => run("crumb.openCustomizations"),
      skills: () => run("crumb.openCustomizations"),
      hooks: () => run("crumb.openCustomizations"),
      plugins: () => run("crumb.openCustomizations"),
      rewind: () => run("crumb.checkpoints.focus"),
      undo: () => run("crumb.undoLastEdit"),
      redo: () => run("crumb.redoLastEdit"),
      copy: () => this.copyAnswer(),
      export: () => this.exportChat(),
      settings: () => run("crumb.openSettings"),
      config: () => run("crumb.openSettings"),
      login: () => this.signIn(),
      logout: () => this.signOut(),
      doctor: () => this.inTerminal("/doctor"),
      cost: () => this.inTerminal("/cost"),
      terminal: () => this.continueInTerminal(),
      help: () => this.showHelp(),
    };
    void commands[name]?.();
    return true;
  }

  private notice(text: string, level: "info" | "error" = "info"): void {
    this.post({ type: "notice", level, text });
  }

  /** Picks a setting by name, or from a list when none is given. */
  private async choose(id: string, wanted: string): Promise<void> {
    await this.ensureSession();
    const view = this.pickers.view().find((candidate) => candidate.id === id);
    if (!view) {
      this.notice(`This session offers no ${id} setting.`);
      return;
    }
    const lower = wanted.toLowerCase();
    let value = view.choices.find(
      (choice) => choice.value.toLowerCase() === lower || choice.name.toLowerCase() === lower,
    )?.value;
    if (value === undefined) {
      const picked = await vscode.window.showQuickPick(
        view.choices.map((choice) => ({
          label: choice.name,
          description: choice.value === view.value ? "current" : undefined,
          detail: choice.description,
          value: choice.value,
        })),
        { placeHolder: view.name },
      );
      value = picked?.value;
    }
    if (value !== undefined) {
      await this.pick(id, value);
    }
  }

  private showContext(): void {
    this.notice(
      this.usage
        ? `Context: ${this.usage.used.toLocaleString()} of ${this.usage.size.toLocaleString()} tokens (estimated).`
        : "Context use is not known yet. Send a message first.",
    );
  }

  private showStatus(): void {
    const settings = this.pickers.view().map((view) => {
      const current = view.choices.find((choice) => choice.value === view.value);
      return `${view.name}: ${current?.name ?? view.value}`;
    });
    this.notice([`Session: ${this.sessionId ?? "not started"}`, `Folder: ${this.root}`, ...settings].join("\n"));
  }

  private showHelp(): void {
    const lines = [
      ...Object.entries(ACTIONS),
      ...Object.entries(PROMPTS).map(([name, template]) => [name, template.description]),
    ].map(([name, description]) => `/${name}  ${description}`);
    this.notice(lines.join("\n"));
  }

  private async compact(focus: string): Promise<void> {
    if (this.agentMeta["com.elixpo.crumb/compact"] !== true) {
      this.notice("Update Crumb to compact from the chat.");
      return;
    }
    if (!this.sessionId || !this.connection || this.busy) {
      this.notice("There is nothing to compact yet.");
      return;
    }
    this.setBusy(true);
    this.post({ type: "compacting" });
    try {
      const result = (await this.connection.extension("_crumb/compact", { sessionId: this.sessionId, focus })) as {
        message?: string;
        tokensBefore?: unknown;
        tokensAfter?: unknown;
        summary?: unknown;
      };
      const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
      this.post({
        type: "compacted",
        text: result.message ?? "Compacted.",
        before: number(result.tokensBefore),
        after: number(result.tokensAfter),
        summary: typeof result.summary === "string" ? result.summary : undefined,
      });
    } catch (error) {
      this.notice(describe(error), "error");
    } finally {
      this.setBusy(false);
      this.sendQueued();
    }
  }

  /** "Try again" on a failed turn: sends the last message again, in its place. */
  private retryLast(): void {
    const last = [...this.transcript].reverse().find((past) => past.type === "user");
    if (last?.type === "user" && last.id !== undefined && messageText(last.text)) {
      void this.retry(last.id, last.text);
    } else {
      this.notice("Send your message again to retry.");
    }
  }

  private async attachResource(): Promise<void> {
    await this.ensureSession();
    const connection = this.connection;
    const sessionId = this.sessionId;
    if (!connection || !sessionId || this.busy || this.agentMeta["com.elixpo.crumb/mcp-resources"] !== true) {
      this.notice("MCP resources need an idle session and an up-to-date Crumb.");
      return;
    }
    await this.attachFrom(() => mcpResources(connection, sessionId));
  }

  private attachScreenshot(): Promise<void> {
    if (!this.canSendImages) {
      this.notice("The configured model does not take images.");
      return Promise.resolve();
    }
    return this.attachFrom(screenshot);
  }

  /** Removes a reply that Crumb is about to write again. */
  private dropDraft(): void {
    const isDraft = (message?: ToWebview) => message?.type === "chunk" && message.kind === "message";
    while (isDraft(this.transcript[this.transcript.length - 1])) {
      this.transcript.pop();
    }
    this.post({ type: "revised" });
  }

  /** The newest answer's text. */
  private lastAnswer(): string {
    let answer = "";
    for (const message of this.transcript) {
      if (message.type === "user") {
        answer = "";
      } else if (message.type === "chunk" && message.kind === "message") {
        answer += message.text;
      }
    }
    return answer;
  }

  private async copyAnswer(): Promise<void> {
    const answer = this.lastAnswer();
    if (!answer) {
      this.notice("There is no answer to copy yet.");
      return;
    }
    await vscode.env.clipboard.writeText(answer);
    this.notice("Copied the last answer.");
  }

  private async exportChat(): Promise<void> {
    let content = "";
    let previous = "";
    for (const message of this.transcript) {
      if (message.type === "user") {
        content += `\n\n## You\n\n${message.text}`;
        previous = "user";
      } else if (message.type === "chunk" && message.kind === "message") {
        content += previous === "message" ? message.text : `\n\n## Crumb\n\n${message.text}`;
        previous = "message";
      } else if (message.type === "tool" && message.title) {
        content += `\n\n- ${message.title}`;
        previous = "tool";
      }
    }
    const document = await vscode.workspace.openTextDocument({ language: "markdown", content: content.trim() });
    await vscode.window.showTextDocument(document);
  }

  /** Types a terminal-only command into a new Crumb terminal. */
  private inTerminal(command: string): void {
    const terminal = vscode.window.createTerminal({ name: "Crumb", cwd: this.root, shellPath: crumbCommand() });
    terminal.show();
    terminal.sendText(command);
  }

  private async ask(params: unknown): Promise<unknown> {
    const request = params as QuestionRequest;
    if (request.sessionId !== this.sessionId) {
      return undefined;
    }
    await this.show();
    const source = new vscode.CancellationTokenSource();
    this.asking = source;
    const askId = ++this.asked;
    try {
      const answers = await new Promise<Answer[] | null>((resolve) => {
        this.openAsk = { askId, tabs: request.questions ?? [request], resolve };
        source.token.onCancellationRequested(() => resolve(null));
        this.post({ type: "ask", askId, tabs: this.openAsk.tabs });
      });
      return toReply(request, answers);
    } finally {
      source.dispose();
      if (this.openAsk?.askId === askId) {
        this.openAsk = undefined;
        this.post({ type: "askClose", askId });
      }
      if (this.asking === source) {
        this.asking = undefined;
      }
    }
  }

  private enqueue(text: string, attached?: ContextItem[]): void {
    this.followUps.push({ id: this.nextFollowUp++, text, attached });
    this.showQueue();
  }

  private showQueue(): void {
    this.post({ type: "queue", items: this.followUps.map(({ id, text }) => ({ id, text })) });
  }

  /** Replaces the old reply when nothing is running or waiting; else it takes its turn. */
  private async retry(id: number, text: string): Promise<void> {
    if (!this.busy && !this.followUps.length) {
      await this.editMessage(id, text);
      return;
    }
    this.enqueue(text, this.sentItems.get(id) ?? []);
    if (!this.busy) {
      this.sendQueued();
    }
  }

  /** A message sent while a turn runs. */
  private async followUp(raw: string, how: "steer" | "queue" | "now"): Promise<void> {
    const text = messageText(raw);
    if (!text) {
      return;
    }
    if (!this.busy) {
      await this.prompt(text);
      return;
    }
    if (how === "steer" && this.sessionId && this.connection && this.attachments.isEmpty) {
      try {
        await this.connection.extension("_crumb/steer", { sessionId: this.sessionId, text });
        this.post({ type: "user", text, steered: true });
        return;
      } catch (error) {
        // An older crumb, or a command or file reference: it waits its turn.
        this.log.appendLine(`Queued instead of steering: ${describe(error)}`);
      }
    }
    if (how === "now") {
      this.followUps.unshift({ id: this.nextFollowUp++, text });
      this.showQueue();
      this.sendNext = true;
      this.cancel();
    } else {
      this.enqueue(text);
    }
  }

  /** Takes the conversation back to before message `id` and sends `raw` in its place. */
  private async editMessage(id: number, raw: string): Promise<void> {
    const at = this.transcript.findIndex(
      (past) => (past.type === "user" || (past.type === "chunk" && past.kind === "user")) && past.id === id,
    );
    if (this.busy || this.sideBusy || at < 0 || !raw.trim()) {
      return;
    }
    // Failed and stopped turns were never kept, so they are not listed.
    const later = droppedMessages(this.sentTexts, id, "rewind");
    if (later.length && this.connection && this.sessionId) {
      if (this.agentMeta["com.elixpo.crumb/edit-message"] !== true) {
        this.notice("Update Crumb to edit sent messages.");
        return;
      }
      this.setBusy(true);
      try {
        await this.connection.extension("_crumb/conversation/rewind", {
          sessionId: this.sessionId,
          messages: later,
        });
      } catch (error) {
        this.notice(describe(error));
        return;
      } finally {
        this.setBusy(false);
      }
    }
    const items = this.sentItems.get(id) ?? [];
    for (const key of [...this.sentTexts.keys(), ...this.sentItems.keys()]) {
      if (key >= id) {
        this.sentTexts.delete(key);
        this.sentItems.delete(key);
      }
    }
    this.transcript.length = at;
    this.post({ type: "truncate", id });
    await this.prompt(raw, items);
  }

  /**
   * "Rewind to here": takes the conversation back to before message `id`
   * and puts `raw` in the message box to edit and send again. With `code`,
   * Crumb also puts back the files its write tools changed since.
   */
  private async rewindTo(id: number, raw: string, code: boolean): Promise<void> {
    const at = this.transcript.findIndex(
      (past) => (past.type === "user" || (past.type === "chunk" && past.kind === "user")) && past.id === id,
    );
    const connection = this.connection;
    const sessionId = this.sessionId;
    if (this.busy || this.sideBusy || at < 0) {
      return;
    }
    const later = droppedMessages(this.sentTexts, id, "rewind");
    let restored: string | undefined;
    if (later.length && connection && sessionId) {
      const menu = branchMenu(this.agentMeta);
      if (!menu.rewind || (code && !menu.rewindCode)) {
        this.notice("Update Crumb to rewind from a sent message.");
        return;
      }
      this.setBusy(true);
      try {
        const result = (await connection.extension("_crumb/conversation/rewind", {
          sessionId,
          messages: later,
          ...(code ? { restoreFiles: true } : {}),
        })) as { files?: unknown } | undefined;
        if (code) {
          restored = restoredSummary(result?.files);
        }
      } catch (error) {
        this.notice(describe(error));
        return;
      } finally {
        this.setBusy(false);
      }
    }
    for (const key of [...this.sentTexts.keys(), ...this.sentItems.keys()]) {
      if (key >= id) {
        this.sentTexts.delete(key);
        this.sentItems.delete(key);
      }
    }
    this.transcript.length = at;
    this.post({ type: "truncate", id });
    if (restored) {
      this.notice(restored);
    }
    this.post({ type: "fill", text: raw });
  }

  /**
   * "Fork from here": a new session whose conversation is this one up to and
   * including the reply to message `id`; this session stays as it is and the
   * chat switches to the new one.
   */
  private async forkFrom(id: number): Promise<void> {
    const connection = this.connection;
    const sessionId = this.sessionId;
    const cwd = this.sessionCwd;
    if (this.busy || this.sideBusy || !connection || !sessionId || !cwd) {
      return;
    }
    if (!branchMenu(this.agentMeta).fork) {
      this.notice("Update Crumb to fork a conversation.");
      return;
    }
    let forked: string | undefined;
    this.setBusy(true);
    try {
      const result = (await connection.extension("_crumb/conversation/fork", {
        sessionId,
        messages: droppedMessages(this.sentTexts, id, "fork"),
      })) as { sessionId?: unknown } | undefined;
      forked = typeof result?.sessionId === "string" ? result.sessionId : undefined;
    } catch (error) {
      this.notice(describe(error));
      return;
    } finally {
      this.setBusy(false);
    }
    if (!forked) {
      this.notice("Crumb did not name the forked session.");
      return;
    }
    await this.openSessionById(forked, cwd);
  }

  private queueAction(action: "now" | "remove", id: number): void {
    const item = this.followUps.find((candidate) => candidate.id === id);
    if (!item) {
      return;
    }
    this.followUps = this.followUps.filter((candidate) => candidate !== item);
    if (action === "now") {
      this.followUps.unshift(item);
      if (this.busy) {
        this.sendNext = true;
        this.cancel();
      } else {
        this.sendQueued();
      }
    }
    this.showQueue();
  }

  private sendQueued(): void {
    const next = this.followUps.shift();
    if (next) {
      this.showQueue();
      void this.prompt(next.text, next.attached);
    }
  }

  private async attachMore(): Promise<void> {
    const connection = this.connection;
    const sessionId = this.sessionId;
    const mcp =
      connection && sessionId && !this.busy && this.agentMeta["com.elixpo.crumb/mcp-resources"] === true
        ? () => mcpResources(connection, sessionId)
        : undefined;
    await this.attachFrom(() =>
      attachMenu(this.sessionCwd ?? this.folders.current(), () => void this.resumeSession(), mcp),
    );
  }

  private async attachFrom(source: () => Promise<import("./attach").NewItem[] | string>): Promise<void> {
    try {
      const items = await source();
      if (typeof items === "string") {
        void vscode.window.showWarningMessage(items);
      } else {
        items.forEach((item) => this.attachments.add(item));
      }
    } catch (error) {
      void vscode.window.showWarningMessage(describe(error));
    }
    await this.reveal();
  }

  private pasteImage(data: string, mimeType: string): void {
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mimeType) || data.length > MAX_IMAGE_BASE64) {
      void vscode.window.showWarningMessage("Crumb attaches PNG, JPEG, GIF and WebP images up to 10 MB.");
      return;
    }
    const uri = vscode.Uri.from({ scheme: "crumb-context", path: `/pasted-image-${this.nextFollowUp++}` });
    this.attachments.add({ kind: "image", uri, label: "Pasted Image", detail: mimeType, text: data, mimeType });
  }

  /** Saves a previewed image in extension storage and opens it. */
  private async openImage(src: unknown): Promise<void> {
    const match = typeof src === "string" ? /^data:image\/(png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)$/.exec(src) : null;
    if (!match || match[2].length > MAX_IMAGE_BASE64) {
      return;
    }
    const folder = vscode.Uri.joinPath(this.context.globalStorageUri, "previews");
    const file = vscode.Uri.joinPath(folder, `image.${match[1]}`);
    await vscode.workspace.fs.createDirectory(folder);
    await vscode.workspace.fs.writeFile(file, Buffer.from(match[2], "base64"));
    await vscode.commands.executeCommand("vscode.open", file);
  }

  private async showRunning(connection: AgentConnection): Promise<void> {
    if (!runningMethods(this.agentMeta)) {
      return;
    }
    try {
      this.postRunning(await connection.extension(RUNNING, {}));
    } catch (error) {
      this.log.appendLine(describe(error));
    }
  }

  private postRunning(value: unknown): void {
    const parsed = parseSnapshot(value).items;
    for (const text of stoppedNotes(this.stopping, parsed)) {
      this.post({ type: "notice", level: "info", text });
    }
    const items = parsed.map((item) => ({
      id: item.id,
      name: item.name,
      kind: item.kind,
      status: item.status,
      activity: item.approval ? `Waiting for approval: ${item.approval}` : item.activity,
      meta: describeItem({ ...item, activity: "", approval: undefined }),
      active: isActive(item.status),
      elapsedMs: item.elapsedMs,
      tokens: item.tokens,
      title: item.title,
      brief: item.brief,
      model: item.model,
      backgroundable: canMoveToBackground(item),
    }));
    this.runningItems = items;
    this.post({ type: "running", items: withDelegated(items, this.delegated.values()) });
  }

  /** `_crumb/agent_started`, `_crumb/agent_report` and the turns Crumb starts itself. */
  private delegation(method: string, params: unknown): void {
    const event = delegationEvent(method, params, this.sessionId);
    if (!event) {
      return;
    }
    switch (event.kind) {
      case "agent":
        this.post({ type: "agentStarted", agent: event.agent });
        this.mapAgent(event.agent.id, event.agent.title, event.agent.status ?? "queued", event.agent);
        break;
      case "report":
        this.post({ type: "agentReport", report: event.report });
        this.mapAgent(event.report.id, event.report.title, event.report.status, {
          ...event.report,
          activity: event.report.firstLine ?? "",
        });
        this.keepTranscript();
        break;
      case "turnStarted":
        if (!this.agentTurns.start(this.busy || this.sideBusy)) {
          this.log.appendLine("Ignored a turn Crumb started while another one runs.");
          break;
        }
        this.nextPrompt = undefined;
        this.post({ type: "agentTurn", reason: event.reason });
        this.setBusy(true);
        break;
      case "turnFinished":
        if (!this.agentTurns.finish()) {
          break;
        }
        this.endAgentTurn(event.stopReason, event.error);
        break;
    }
  }

  /** Closes a turn Crumb started itself, then sends what the user queued meanwhile. */
  private endAgentTurn(stopReason: string | undefined, error: string | undefined): void {
    const stopped = stopReason === "cancelled";
    if (error) {
      this.post({ type: "notice", level: "error", text: withHint(error) });
    } else {
      this.post({ type: "turnEnd", stopReason: stopReason ?? "end_turn", at: Date.now() });
    }
    announceTurnEnd(this.view?.visible === true, error ?? stopReason ?? "end_turn", !!error);
    this.asking?.cancel();
    this.approvals.cancelAll(CHAT_GROUP);
    this.setBusy(false);
    this.keepTranscript();
    this.sessionChanged.fire();
    if (this.sendNext || !stopped) {
      this.sendNext = false;
      this.sendQueued();
    }
  }

  /** Puts a sub-agent on the agent map, beside what `_crumb/running` lists. */
  private mapAgent(
    id: string,
    title: string,
    status: string,
    details: { activity?: string; tokens?: number; model?: string; elapsedMs?: number; brief?: string },
  ): void {
    const mapped = runningStatus(status);
    const known = this.delegated.get(id);
    const card: RunningCard = {
      id,
      name: title,
      kind: "agent",
      status: mapped,
      activity: details.activity ?? known?.activity ?? "",
      meta: describeItem({
        id,
        kind: "agent",
        name: title,
        status: mapped,
        activity: "",
        elapsedMs: details.elapsedMs ?? 0,
        tokens: details.tokens,
      }),
      active: mapped === "running",
      elapsedMs: details.elapsedMs ?? known?.elapsedMs ?? 0,
      tokens: details.tokens ?? known?.tokens,
      title,
      brief: details.brief ?? known?.brief,
      model: details.model ?? known?.model,
    };
    this.delegated.set(id, card);
    this.post({ type: "running", items: withDelegated(this.runningItems, this.delegated.values()) });
    // Crumb lists its sub-agents in the running view too; take its fresher view.
    if (this.connection && runningMethods(this.agentMeta)) {
      void this.showRunning(this.connection);
    }
  }

  /** Stops an item; its final status (who stopped it, how it ended, its
   * last line) shows in the chat once it has ended. */
  private async stopItem(id: string): Promise<void> {
    const connection = this.connection;
    if (!connection) {
      return;
    }
    try {
      await connection.extension(STOP, { id });
    } catch (error) {
      this.post({ type: "notice", level: "error", text: describe(error) });
      return;
    }
    this.stopping.add(id);
    void this.showRunning(connection);
  }

  /** Moves a foreground `run_shell` command to the background; the agent's
   * tool call then returns with the job number and the turn carries on. */
  private async backgroundItem(id: string): Promise<void> {
    const connection = this.connection;
    if (!connection) {
      return;
    }
    if (!runningMethods(this.agentMeta)?.has(BACKGROUND)) {
      this.post({ type: "notice", level: "error", text: "This version of Crumb cannot move commands to the background." });
      return;
    }
    try {
      await connection.extension(BACKGROUND, { id });
    } catch (error) {
      this.post({ type: "notice", level: "error", text: describe(error) });
    }
    void this.showRunning(connection);
  }

  /** Lists memory for the map, after running the user's action from it, if any. */
  private async memory(message?: MemoryMapMessage): Promise<void> {
    await this.ensureSession();
    const sessionId = this.sessionId;
    const connection = this.connection;
    if (!sessionId || !connection) {
      return;
    }
    try {
      if (message?.action) {
        await runMemoryAction(connection, sessionId, message);
      }
    } catch (error) {
      this.post({ type: "notice", level: "error", text: describe(error) });
    }
    try {
      this.post({ type: "memory", ...(await listMemory(connection, sessionId)) });
    } catch (error) {
      this.post({ type: "notice", level: "error", text: describe(error) });
    }
  }

  newSession(): void {
    if (this.busy) {
      this.cancel();
      this.post({ type: "notice", level: "info", text: "Stopping the current turn. Start a new session once it ends." });
      return;
    }
    const previous = this.sessionId;
    this.generation++;
    this.sessionId = undefined;
    this.dropRecovery();
    this.sessionRecord.closed();
    this.approvals.reset();
    this.sessionCwd = undefined;
    this.followUps = [];
    this.showQueue();
    this.post({ type: "reset" });
    this.resetPickers();
    this.sessionChanged.fire();
    if (previous && this.connection && !this.connection.isClosed) {
      this.connection.closeSession(previous).catch((error: unknown) => this.log.appendLine(describe(error)));
    }
    // A session still being opened is dropped first, then a new one is made.
    void Promise.resolve(this.creating).then(() => this.ensureSession());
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
    await this.reopen(sessionId, cwd);
  }

  /** Opens a session as `openSessionById` does; true once it is the chat's session. */
  private async reopen(sessionId: string, cwd: string, reveal = true): Promise<boolean> {
    if (reveal) {
      void this.show();
    }
    if (this.busy) {
      void vscode.window.showInformationMessage("Crumb is running a turn. Stop it or wait for it to end first.");
      return false;
    }
    if (sessionId === this.sessionId && cwd === this.sessionCwd) {
      return true;
    }
    try {
      const agent = await this.agent();
      if (this.busy) {
        return false;
      }
      const previous = this.sessionId;
      // Replayed messages are for the new session, so take it first.
      this.sessionId = sessionId;
      this.sessionCwd = cwd;
      this.approvals.reset();
      this.post({ type: "reset" });
      this.showPin();
      this.resetPickers();
      this.setBusy(true);
      if (previous && previous !== sessionId) {
        await agent.closeSession(previous).catch((error: unknown) => this.log.appendLine(describe(error)));
      }
      // After a crash the old `crumb acp` may still hold the session for a
      // few seconds, until it notices this window's previous host is gone.
      const opened = await retryWhileBusy(() => openSession(agent, sessionId, cwd), {
        waiting: () => this.post({ type: "notice", level: "info", text: BUSY_WAITING_TEXT }),
      });
      // A cut-off turn stays marked until the next turn, in case of another crash.
      this.sessionRecord.opened(sessionId, cwd, this.recovery?.record.sessionId === sessionId && this.recovery.interrupted);
      if (this.recovery && this.recovery.record.sessionId !== sessionId) {
        this.dropRecovery();
      }
      await this.restoreTranscript(sessionId, opened.replayed);
      await this.loadName(agent, sessionId, cwd);
      await this.restoreTools(agent, sessionId);
      // The resumed session's own mode, model and effort, and its checkpoints.
      this.resetPickers(opened.setup);
      this.sessionChanged.fire();
      if (!opened.replayed) {
        const text = "Resumed the session. This crumb cannot show earlier messages; update Crumb to see them.";
        this.post({ type: "notice", level: "info", text });
      }
      return true;
    } catch (error) {
      this.sessionId = undefined;
      this.sessionCwd = undefined;
      this.post({ type: "notice", level: "error", text: withHint(describe(error)) });
      return false;
    } finally {
      this.setBusy(false);
    }
  }

  /**
   * Decides at activation whether to bring back the session a crash or an
   * unexpected exit left behind. True when the chat should be revealed; the
   * session is reopened once the chat is ready, or by the next message.
   */
  planRecovery(): boolean {
    this.recovery = recoveryFor(this.sessionRecord.get(), {
      now: Date.now(),
      enabled: recoveryEnabled(),
      folders: workspacePaths().map((folder) => folder.path),
    });
    if (this.recovery) {
      this.log.appendLine(
        `Recovering session ${this.recovery.record.sessionId} after an unexpected exit` +
          (this.recovery.interrupted ? " (a turn was running)" : ""),
      );
    }
    return this.recovery !== undefined;
  }

  /** The extension is deactivating normally. */
  shutdown(): void {
    this.sessionRecord.shutdown();
  }

  /** Reopens the pending recovery's session, with its conversation, and shows the banner. */
  private async recover(): Promise<void> {
    const pending = this.recovery;
    if (!pending || pending.loaded) {
      return;
    }
    const { sessionId, folder } = pending.record;
    if (await this.reopen(sessionId, folder)) {
      pending.loaded = true;
      this.post({
        type: "recovered",
        text:
          "Recovered your session after an unexpected exit" +
          (pending.interrupted ? ". The last turn was interrupted." : "."),
        interrupted: pending.interrupted,
      });
      return;
    }
    this.post({
      type: "notice",
      level: "info",
      text: `Could not reopen your last session (${sessionId}). Your next message tries again and goes to that session; New Chat starts over.`,
    });
  }

  private dropRecovery(): void {
    if (this.recovery) {
      this.recovery = undefined;
      this.post({ type: "recoveredClear" });
    }
  }

  /** A click on the recovery banner. Nothing is sent without the click. */
  private recoveryAction(action: "continue" | "new" | "dismiss"): void {
    this.post({ type: "recoveredClear" });
    if (action === "new") {
      this.newSession();
    } else if (action === "continue" && this.recovery?.interrupted) {
      void this.prompt("continue");
    } else {
      this.post({ type: "focusInput" });
    }
  }

  /**
   * After `crumb acp` died under an open session: starts it again with
   * backoff and reopens the same session. While this runs, or once it gives
   * up, the next message reopens that session itself.
   */
  private async restartAgent(): Promise<void> {
    const pending = this.recovery;
    if (this.restarting || !pending) {
      return;
    }
    this.restarting = true;
    try {
      const outcome = await restartWithBackoff(
        this.restarts,
        async () => {
          if (!(await this.reopen(pending.record.sessionId, pending.record.folder, false))) {
            throw new Error("the session did not reopen");
          }
        },
        {
          wanted: () =>
            !this.disposed && this.recovery === pending && !pending.loaded && !this.sessionId && !this.busy,
          failed: (error, attempt) => this.log.appendLine(`Restart ${attempt} of crumb acp failed: ${describe(error)}`),
        },
      );
      if (outcome === "restored") {
        pending.loaded = true;
        this.post({
          type: "recovered",
          text: "Crumb restarted · session restored" + (pending.interrupted ? ". The last turn was interrupted." : "."),
          interrupted: pending.interrupted,
        });
      } else if (outcome === "gaveUp") {
        this.post({
          type: "notice",
          level: "error",
          text: "Crumb could not be restarted. Send a message to try again; it goes to the same session.",
        });
      }
    } finally {
      this.restarting = false;
    }
  }

  private get transcripts(): string {
    return vscode.Uri.joinPath(this.context.globalStorageUri, "transcripts").fsPath;
  }

  /** Replaces the agent's replay, which has only questions and answers, with what was shown. */
  private async restoreTranscript(sessionId: string, replayed: boolean): Promise<void> {
    const saved = await loadTranscript(this.transcripts, sessionId);
    if (!saved || sessionId !== this.sessionId || (replayed && !stillCurrent(saved, [...this.sentTexts.values()]))) {
      return;
    }
    const usage = this.usage;
    this.post({ type: "reset" });
    this.usage = usage;
    for (const message of saved.messages) {
      this.post(message as unknown as ToWebview);
      if (typeof message.id === "number") {
        this.nextMessage = Math.max(this.nextMessage, message.id + 1);
      }
    }
    for (const [id, text] of saved.sent) {
      this.sentTexts.set(id, text);
    }
  }

  private keepTranscript(): void {
    const sessionId = this.sessionId;
    if (!sessionId) {
      return;
    }
    const transcript = { sent: [...this.sentTexts], messages: this.transcript.map((message) => ({ ...message }) as Saved) };
    this.saving = this.saving
      .then(() => saveTranscript(this.transcripts, sessionId, transcript))
      .catch((error: unknown) => this.log.appendLine(`Could not save the chat: ${describe(error)}`));
  }

  private vote(id: number, rating: Rating): void {
    if (!this.sentItems.has(id) && !this.sentTexts.has(id)) {
      return;
    }
    this.transcript = this.transcript.filter((past) => past.type !== "vote" || past.id !== id);
    this.post({ type: "vote", id, rating });
    this.keepTranscript();
    const meta = this.transcript.find((past) => past.type === "turnMeta" && past.id === id);
    const model = meta?.type === "turnMeta" ? meta.model : undefined;
    const entry = { at: new Date().toISOString(), rating, model, sessionId: this.sessionId, turn: id };
    void saveFeedback(os.homedir(), entry).catch((error: unknown) =>
      this.log.appendLine(`Could not save the rating: ${describe(error)}`),
    );
  }

  private async suggest(id: number): Promise<void> {
    if (["off", "0", "false"].includes(process.env.CRUMB_SUGGESTIONS ?? "")) {
      return;
    }
    // Crumb's own suggestion first; else the local guess, which needs no model call.
    const suggested = this.nextPrompt;
    this.nextPrompt = undefined;
    const start = this.transcript.findIndex((past) => past.type === "user" && past.id === id);
    if (start < 0 && !suggested) {
      return;
    }
    const text = suggested ?? (await suggestNext(this.transcript.slice(start) as Saved[], this.root));
    if (text && !this.busy) {
      this.post({ type: "suggest", text });
    }
  }

  /** The folder new work happens in. */
  get root(): string {
    return this.sessionCwd ?? this.folders.current();
  }

  /** Whether the chat is on screen. */
  get visible(): boolean {
    return this.panel?.visible ?? this.view?.visible ?? false;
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
    this.dropRecovery();
    this.sessionRecord.closed();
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
    this.asking?.cancel();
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
    void this.show().then(() => this.post({ type: "showPlan" }));
  }

  signIn(): void {
    const terminal = vscode.window.createTerminal({
      name: "Crumb sign-in",
      shellPath: crumbCommand(),
      shellArgs: ["auth", "login"],
    });
    terminal.show();
    const closed = vscode.window.onDidCloseTerminal((candidate) => {
      if (candidate === terminal) {
        closed.dispose();
        void this.checkAuth();
      }
    });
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
    const warning =
      value === "full-access"
        ? UNRESTRICTED
        : value === "sensitive-only"
          ? RISKY_ONLY
          : value === "auto"
            ? AUTO
            : id === "sandbox" && value === "off"
            ? SANDBOX_OFF
            : undefined;
    if (warning && !(await this.confirm(warning))) {
      this.showPickers();
      return;
    }
    const sessionId = this.sessionId;
    const connection = this.connection;
    if (id === "permissions") {
      await this.context.workspaceState.update(PERMISSION_LEVEL, KEPT_LEVELS.has(value) ? value : undefined);
    }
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

  /** Asks in the chat, or with VS Code's dialog when the chat cannot draw it. */
  private async confirm(question: Question): Promise<boolean> {
    this.answerConfirm(false);
    await this.show();
    if (!this.webview || !this.ready) {
      const detail = [question.body, ...question.points].join("\n");
      const picked = await vscode.window.showWarningMessage(question.title, { modal: true, detail }, question.action);
      return picked === question.action;
    }
    return new Promise((resolve) => {
      this.confirming = resolve;
      this.post({ type: "confirm", ...question });
    });
  }

  private answerConfirm(allow: boolean): void {
    this.confirming?.(allow);
    this.confirming = undefined;
  }

  /** Takes a new session's pickers, or clears them without one. */
  private resetPickers(setup?: SessionSetup): void {
    this.pickers.reset(setup);
    this.showPickers();
    if (setup) {
      void this.restoreLevel();
    }
  }

  /** Sets the permission level picked last in this workspace on a new or reloaded session. */
  private async restoreLevel(): Promise<void> {
    const saved = this.context.workspaceState.get<string>(PERMISSION_LEVEL);
    const picker = this.pickers.view().find((candidate) => candidate.id === "permissions");
    const sessionId = this.sessionId;
    const connection = this.connection;
    if (
      !saved ||
      !KEPT_LEVELS.has(saved) ||
      !picker ||
      picker.value === saved ||
      !picker.choices.some((choice) => choice.value === saved) ||
      !sessionId ||
      !connection ||
      connection.isClosed
    ) {
      return;
    }
    try {
      await this.pickers.choose(connection, sessionId, "permissions", saved);
    } catch {
      return;
    }
    if (sessionId === this.sessionId) {
      this.showPickers();
    }
  }

  private showPickers(): void {
    this.post({ type: "pickers", pickers: this.pickers.view(), hidden: this.hiddenModels() });
  }

  /** The models Crumb offers, for the language models page. */
  models(): PickerView | undefined {
    return this.pickers.view().find((picker) => picker.id === "model");
  }

  hiddenModels(): string[] {
    return this.context.globalState.get<string[]>(HIDDEN_MODELS, []);
  }

  async setModelHidden(value: string, hidden: boolean): Promise<void> {
    const others = this.hiddenModels().filter((id) => id !== value);
    await this.context.globalState.update(HIDDEN_MODELS, hidden ? [...others, value] : others);
    this.showPickers();
  }

  /** Starts `crumb acp` if it is not running. */
  connect(): Promise<AgentConnection> {
    return this.agent();
  }

  dispose(): void {
    this.disposed = true;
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

  private async restoreTools(
    agent: { extension(method: string, params: object): Promise<unknown> },
    sessionId: string,
  ): Promise<void> {
    const disabled = this.context.workspaceState.get<string[]>(DISABLED_TOOLS, []);
    if (disabled.length && this.agentMeta[TOOLS_CAPABILITY] === true) {
      await agent.extension("_crumb/tools/set", { sessionId, disabled });
    }
  }

  private lastContext?: { sessionId: string; info: object };

  /** What fills the context; the totals alone when the agent cannot say. */
  private async showContextInfo(): Promise<void> {
    if (!this.usage) {
      return;
    }
    const totals = { ...this.usage };
    const connection = this.connection;
    const sessionId = this.sessionId;
    if (!connection || !sessionId || this.busy) {
      const last = this.lastContext?.sessionId === sessionId ? this.lastContext?.info : undefined;
      const note = last ? "Details are from before this turn." : "The breakdown is shown between turns.";
      this.post({ type: "contextInfo", info: { ...last, ...totals, note } });
      return;
    }
    if (this.agentMeta["com.elixpo.crumb/context"] !== true) {
      this.post({ type: "contextInfo", info: { ...totals, note: "Update Crumb to see the breakdown." } });
      return;
    }
    try {
      const info = (await connection.extension("_crumb/context", { sessionId })) as object;
      this.lastContext = { sessionId, info };
      this.post({ type: "contextInfo", info });
    } catch (error) {
      this.post({ type: "contextInfo", info: { ...totals, note: describe(error) } });
    }
  }

  /** Lists the session's tools, after switching off `disabled` if given. */
  private async configureTools(disabled?: unknown): Promise<void> {
    const note = (text: string) => this.post({ type: "tools", tools: [], note: text });
    try {
      await this.ensureSession();
      const connection = this.connection;
      const sessionId = this.sessionId;
      if (!connection || !sessionId || this.busy) {
        note("Tools can be changed once Crumb is connected and idle.");
        return;
      }
      if (this.agentMeta[TOOLS_CAPABILITY] !== true) {
        note("Update Crumb to choose individual tools.");
        return;
      }
      if (Array.isArray(disabled)) {
        const names = disabled.filter((name): name is string => typeof name === "string");
        await connection.extension("_crumb/tools/set", { sessionId, disabled: names });
        await this.context.workspaceState.update(DISABLED_TOOLS, names);
        return;
      }
      const listed = (await connection.extension("_crumb/tools/list", { sessionId })) as { tools?: ToolChoice[] };
      this.post({ type: "tools", tools: listed.tools ?? [] });
    } catch (error) {
      note(describe(error));
    }
  }

  private receive(message: FromWebview): void {
    switch (message.type) {
      case "tools":
        void this.configureTools(message.disabled);
        break;
      case "ready":
        this.ready = true;
        void this.webview?.postMessage({ type: "welcome", firstTime: !this.context.globalState.get(WELCOMED) });
        void this.context.globalState.update(WELCOMED, true);
        // Before the replay, so restored turns fold the same way.
        void this.webview?.postMessage(this.settingsMessage());
        for (const past of [...this.transcript, ...this.queued.splice(0).filter((late) => !this.transcript.includes(late))]) {
          void this.webview?.postMessage(past);
        }
        this.showName();
        if (this.openAsk) {
          this.post({ type: "ask", askId: this.openAsk.askId, tabs: this.openAsk.tabs });
        }
        this.post({ type: "context", items: this.attachments.chips() });
        this.showActiveFile();
        this.showPickers();
        this.showQueue();
        this.post({ type: "branching", ...branchMenu(this.agentMeta) });
        if (this.usage) {
          this.post({ type: "usage", ...this.usage });
        }
        // The built-in commands work before a session starts, so `/` opens
        // its menu on a fresh chat as `@` does.
        this.postCommands();
        if (this.sessionId) {
          void this.showLastSession();
        } else {
          this.post({ type: "auth", state: "checking" });
          void this.checkAuth();
        }
        break;
      case "prompt":
        // Blank messages are never sent, whatever the webview says.
        if (canSend(message.text, this.attachments.isEmpty ? 0 : 1)) {
          void this.prompt(message.text);
        }
        break;
      case "history":
        void this.history(message);
        break;
      case "followUp":
        if (messageText(message.text)) {
          void this.followUp(message.text, message.how);
        }
        break;
      case "queue":
        this.queueAction(message.action, message.id);
        break;
      case "vote":
        this.vote(message.id, message.rating === "up" || message.rating === "down" ? message.rating : "none");
        break;
      case "retry":
        if (messageText(message.text)) {
          void this.retry(message.id, message.text);
        }
        break;
      case "edit":
        void this.editMessage(message.id, message.text);
        break;
      case "rewind":
        if (typeof message.id === "number" && typeof message.text === "string") {
          void this.rewindTo(message.id, message.text, message.code === true);
        }
        break;
      case "fork":
        if (typeof message.id === "number") {
          void this.forkFrom(message.id);
        }
        break;
      case "attach":
        void this.attachMore();
        break;
      case "image":
        if (this.canSendImages) {
          this.pasteImage(message.data, message.mimeType);
        } else {
          void vscode.window.showWarningMessage("The configured model does not take images.");
        }
        break;
      case "auth":
        void this.signInWith(message.action);
        break;
      case "panel":
        if (message.name === "memory") {
          void this.memory();
        } else if (this.connection) {
          void this.showRunning(this.connection);
        }
        break;
      case "stopItem":
        void this.stopItem(message.id);
        break;
      case "backgroundItem":
        if (typeof message.id === "string") {
          void this.backgroundItem(message.id);
        }
        break;
      case "openItem":
        if (typeof message.id === "string") {
          void vscode.commands.executeCommand("crumb.running.openOutput", message.id);
        }
        break;
      case "memory":
        void this.memory(message);
        break;
      case "leave":
        this.leave();
        break;
      case "cancel":
        this.cancel();
        break;
      case "newSession":
        this.newSession();
        break;
      case "recovery":
        this.recoveryAction(message.action);
        break;
      case "answered":
        if (this.openAsk?.askId === message.askId) {
          this.openAsk.resolve(message.answers);
        }
        break;
      case "back":
        if (this.busy) {
          this.notice("Stop the turn or wait for it to end before going back.", "info");
        } else {
          this.newSession();
        }
        break;
      case "renameChat":
        void this.renameChat(message.title);
        break;
      case "pinChat":
        void this.togglePin();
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
      case "toggleActiveFile":
        void this.toggleActiveFile();
        break;
      case "fileSuggest":
        void this.suggestFiles(String(message.query ?? ""), Number(message.id));
        break;
      case "attachSuggested":
        void this.attachSuggested(String(message.path ?? ""));
        break;
      case "resumeLast":
        if (this.lastSession) {
          void this.openSessionById(this.lastSession.sessionId, this.lastSession.folder);
        }
        break;
      case "contextInfo":
        void this.showContextInfo();
        break;
      case "compact":
        if (!this.busy) {
          void this.compact("");
        }
        break;
      case "retryNow":
        if (this.connection && this.sessionId) {
          this.connection.extension(RETRY_NOW, { sessionId: this.sessionId }).catch((error: unknown) => this.log.appendLine(describe(error)));
        }
        break;
      case "retryPrompt":
        this.retryLast();
        break;
      case "manageModels":
        void vscode.commands.executeCommand("crumb.manageModels");
        break;
      case "openImage":
        this.openImage(message.src).catch((error: unknown) => this.log.appendLine(describe(error)));
        break;
      case "openFile": {
        const target = linkTarget(message);
        if (target) {
          openLink(target, this.sessionCwd ?? this.folders.current()).catch((error: unknown) => this.log.appendLine(describe(error)));
        }
        break;
      }
      case "confirmed":
        this.answerConfirm(message.allow === true);
        break;
      case "pick":
        void this.pick(message.id, message.value);
        break;
      case "cycleMode":
        this.cycleMode();
        break;
    }
  }

  private post(message: ToWebview): void {
    this.record(message);
    if (this.webview && this.ready) {
      void this.webview.postMessage(message);
    } else if (this.queued.length < MAX_QUEUED) {
      this.queued.push(message);
    }
  }

  private record(message: ToWebview): void {
    if (message.type === "reset") {
      this.transcript = [];
      this.delegated.clear();
      this.runningItems = [];
      this.usage = undefined;
      this.sentTexts.clear();
      this.sentItems.clear();
    } else if (
      ["user", "chunk", "tool", "turnEnd", "turnMeta", "vote", "notice", "plan", "agentStarted", "agentReport", "agentTurn", "compacted"].includes(
        message.type,
      )
    ) {
      this.transcript.push(message);
      if (this.transcript.length > MAX_QUEUED) {
        this.transcript.shift();
      }
    }
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.post({ type: "busy", busy });
  }

  /** Tells the webview which file the open-file chip names; only the live view needs it. */
  private showActiveFile(): void {
    if (!this.webview || !this.ready) {
      return;
    }
    const file = this.activeFile;
    const name = file && (file.path.slice(file.path.lastIndexOf("/") + 1) || "Untitled");
    const selection = this.selectedLines || undefined;
    const message: ToWebview = file
      ? { type: "activeFile", name, path: displayPath(file), selection }
      : { type: "activeFile" };
    void this.webview.postMessage(message);
  }

  /**
   * The note naming the editor's open file and selected lines, sent with each
   * message unless the file is attached already or `crumb.shareOpenFile` is off.
   */
  private openFileNote(items: ContextItem[]): string | undefined {
    const file = this.activeFile;
    if (!file || !vscode.workspace.getConfiguration("crumb").get<boolean>("shareOpenFile", true)) {
      return undefined;
    }
    if (items.some((item) => item.kind === "file" && item.uri.toString() === file.toString())) {
      return undefined;
    }
    const editor = vscode.window.visibleTextEditors.find((shown) => shown.document.uri.toString() === file.toString());
    const selection = editor?.selection;
    const lines =
      selection && !selection.isEmpty
        ? { start: selection.start.line + 1, end: selection.end.line + (selection.end.character === 0 ? 0 : 1) }
        : undefined;
    return openFileNote(displayPath(file), lines && lines.end >= lines.start ? lines : undefined);
  }

  /** The open-file chip: attaches the active editor's file to the next message, or takes it off again. */
  private async toggleActiveFile(): Promise<void> {
    const file = this.activeFile;
    if (!file) {
      return;
    }
    const attached = this.attachments.fileId(file);
    if (attached) {
      this.attachments.remove(attached);
      return;
    }
    const item = await fileItem(file);
    if (typeof item === "string") {
      void vscode.window.showWarningMessage(item);
    } else {
      this.attachments.add(item);
    }
  }

  /** How long the listed workspace files are reused for the `@` popup. */
  private static readonly SUGGEST_TTL_MS = 10_000;

  private suggestableFiles(): Promise<Map<string, vscode.Uri>> {
    const now = Date.now();
    if (!this.suggestCache || now - this.suggestCache.at > ChatViewProvider.SUGGEST_TTL_MS) {
      const files = suggestableFiles()
        .then((uris) => new Map(uris.map((uri) => [displayPath(uri).replace(/\\/g, "/"), uri] as const)))
        .catch(() => new Map<string, vscode.Uri>());
      this.suggestCache = { at: now, files };
    }
    return this.suggestCache.files;
  }

  /** Answers the `@` popup: workspace files matching `query`, open editors first. */
  private async suggestFiles(query: string, id: number): Promise<void> {
    const files = await this.suggestableFiles();
    const recent = recentFiles().map((uri) => displayPath(uri));
    const rows = [...files.keys()].map(toSuggestion);
    this.post({ type: "fileSuggestions", id, items: rankFiles(rows, query.slice(0, 200), recent) });
  }

  /** Attaches a file the `@` popup offered; any other path is ignored. */
  private async attachSuggested(relative: string): Promise<void> {
    const uri = (await this.suggestableFiles()).get(relative);
    if (!uri) {
      return;
    }
    const item = await fileItem(uri);
    if (typeof item === "string") {
      void vscode.window.showWarningMessage(item);
    } else {
      this.attachments.add(item);
    }
  }

  /** Tells the welcome screen about the newest earlier session of this workspace, if any. */
  private async showLastSession(): Promise<void> {
    const connection = this.connection;
    const cwd = this.sessionCwd ?? this.folders.current();
    if (!connection || connection.isClosed) {
      return;
    }
    try {
      const latest = latestSession(await connection.listSessions(cwd), this.sessionId);
      this.lastSession = latest && { sessionId: latest.sessionId, folder: cwd };
      this.post(latest ? { type: "lastSession", show: true, title: latest.title } : { type: "lastSession", show: false });
    } catch (error) {
      this.log.appendLine(describe(error));
    }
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

  private async prompt(raw: string, attached?: ContextItem[]): Promise<void> {
    const typed = messageText(raw);
    const command = this.slash(typed);
    if (command === true) {
      return;
    }
    let text = command || typed;
    if (this.busy || (!text && this.attachments.isEmpty)) {
      return;
    }
    // After a crash, the first message goes to the session that was open.
    if (this.recovery && !this.sideBusy) {
      const recovery = this.recovery;
      const route = routeMessage(text, recovery);
      if (route.load) {
        await this.creating;
        if (!(await this.reopen(route.load.sessionId, route.load.folder))) {
          this.dropRecovery();
          if (isContinue(text)) {
            this.post({
              type: "notice",
              level: "error",
              text: "The interrupted session could not be reopened, so there is nothing to continue. Send a new request to start a new chat.",
            });
            return;
          }
          this.post({ type: "notice", level: "info", text: "Your last session could not be reopened; this message starts a new chat." });
        } else {
          recovery.loaded = true;
        }
      }
      if (this.recovery === recovery) {
        text = route.text;
        this.dropRecovery();
      }
      if (this.busy) {
        return;
      }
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
    let stopped = false;
    const items: ContextItem[] = attached ?? this.attachments.take();
    const id = this.nextMessage++;
    this.sentItems.set(id, items);
    this.post({
      type: "user",
      id,
      at: Date.now(),
      text: typed,
      attachments: items.length ? items.map((item) => ({ label: item.label, preview: imagePreview(item) })) : undefined,
    });
    let sent = false;
    try {
      const note = this.openFileNote(items);
      const blocks = [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...(note ? [{ type: "text" as const, text: note }] : []),
        ...(await contextBlocks(items)),
      ];
      const chosen = this.sessionId ? undefined : await this.folders.choose();
      await this.creating;
      const agent = await this.agent();
      if (!this.sessionId) {
        await this.createSession(chosen);
      }
      if (!this.sessionId) {
        throw new Error("No session could be opened. Send the message again.");
      }
      sent = true;
      // Both requests go out around the prompt, so neither delays it.
      const before = this.sessionReport(agent, this.sessionId);
      this.nextPrompt = undefined;
      this.agentDied = false;
      this.sessionRecord.turnStarted();
      const turn = await agent.promptTurn(this.sessionId, blocks);
      this.sessionRecord.turnEnded();
      this.restarts.reset();
      const stopReason = turn.stopReason;
      this.nextPrompt = nextPromptOf(turn.meta) ?? this.nextPrompt;
      stopped = stopReason === "cancelled";
      if (!stopped && text) {
        this.sentTexts.set(id, text);
      }
      this.post({ type: "turnEnd", stopReason, at: Date.now() });
      void this.postTurnMeta(id, before, this.sessionReport(agent, this.sessionId));
      announceTurnEnd(this.view?.visible === true, stopReason);
    } catch (error) {
      if (!sent) {
        this.attachments.restore(items);
      } else if (!this.agentDied) {
        // A turn cut off by crumb dying stays marked, for the continue prompt.
        this.sessionRecord.turnEnded();
      }
      // The chat shows a short card for network failures; the whole error goes here.
      this.log.appendLine(`The turn failed: ${describe(error)}`);
      this.post({ type: "notice", level: "error", text: withHint(describe(error)) });
      announceTurnEnd(this.view?.visible === true, describe(error), true);
    } finally {
      this.asking?.cancel();
      this.approvals.cancelAll(CHAT_GROUP);
      this.setBusy(false);
      this.keepTranscript();
      if (sent && !stopped) {
        void this.suggest(id);
      }
      this.sessionChanged.fire();
      // Stop holds the queue; "send now" stops in order to send.
      if (this.sendNext || (sent && !stopped)) {
        this.sendNext = false;
        this.sendQueued();
      }
    }
  }

  /** The session's model and total cost, if the agent can say. */
  private async sessionReport(agent: AgentConnection, sessionId: string): Promise<SessionReport | undefined> {
    try {
      return (await agent.extension("_crumb/context", { sessionId })) as SessionReport;
    } catch {
      return undefined;
    }
  }

  private async postTurnMeta(
    id: number,
    before: Promise<SessionReport | undefined>,
    after: Promise<SessionReport | undefined>,
  ): Promise<void> {
    const [start, end] = await Promise.all([before, after]);
    if (!end || !this.sentItems.has(id)) {
      return;
    }
    const spent = typeof end.cost === "number" ? end.cost - (start?.cost ?? 0) : -1;
    this.post({
      type: "turnMeta",
      id,
      model: end.model ?? undefined,
      cost: spent >= 0 ? spent : undefined,
      unit: end.model?.startsWith("pollinations/") ? "pollen" : "cost",
    });
    this.keepTranscript();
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
      ask: (params) => this.ask(params),
      log: (line) => this.log.appendLine(line),
      exited: (reason) => this.exited(connection, reason),
      agentTurns: true,
      retries: true,
      extensionNotification: (method, params) => {
        if (method === CHANGED) {
          this.postRunning(params);
        }
        this.delegation(method, params);
        const retrying = retryNotice(method, params, this.sessionId);
        if (retrying) {
          this.log.appendLine(`Retrying the model (attempt ${retrying.attempt} of ${retrying.maxAttempts}): ${retrying.message}`);
          this.post({ type: "retrying", at: Date.now(), ...retrying });
        }
        this.agentNotified.fire({ method, params });
      },
    });
    this.connection = connection;
    try {
      const version = String(this.context.extension.packageJSON.version ?? "0.0.0");
      const info = await connection.initialize(version);
      this.agentMeta = info.agentCapabilities?._meta ?? {};
      this.post({ type: "branching", ...branchMenu(this.agentMeta) });
      this.canSendImages =
        (info.agentCapabilities as { promptCapabilities?: { image?: boolean } } | undefined)?.promptCapabilities?.image === true;
      void this.showRunning(connection);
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
    this.generation++;
    const lost = this.sessionId && this.sessionCwd ? { sessionId: this.sessionId, folder: this.sessionCwd } : undefined;
    this.agentDied = true;
    this.sessionId = undefined;
    this.post({ type: "running", items: [] });
    this.approvals.cancelAll();
    this.resetPickers();
    this.commandLists.clear();
    this.postCommands();
    this.sessionChanged.fire();
    this.agentChanged.fire(undefined);
    this.sessionCwd = undefined;
    this.delegated.clear();
    this.runningItems = [];
    // An agent-started turn ends here; recovery below still reopens the session.
    const agentTurnEnded = this.agentTurns.finish();
    if (agentTurnEnded) {
      this.endAgentTurn(undefined, reason);
    }
    if (lost && this.restarting) {
      // A restart try died while reopening; the next try runs on its own.
      return;
    }
    if (lost && !this.disposed) {
      // The next message goes to the same session, and Crumb restarts on its own.
      const record = this.sessionRecord.get();
      const interrupted = record?.sessionId === lost.sessionId && record.turnInProgress;
      this.recovery = {
        record: { ...lost, turnInProgress: interrupted, lastActive: Date.now(), cleanShutdown: false },
        interrupted,
        loaded: false,
      };
      if (recoveryEnabled()) {
        this.post({ type: "notice", level: "error", text: `${reason} Restarting Crumb and reopening the session.` });
        void this.restartAgent();
      } else {
        this.post({ type: "notice", level: "error", text: `${reason} Send a message to start it again in the same session.` });
      }
      return;
    }
    if (agentTurnEnded) {
      return;
    }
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
        this.postCommands();
      }
      return;
    }
    if (update.sessionUpdate === "usage_update") {
      const { used, size, _meta } = update as unknown as { used?: unknown; size?: unknown; _meta?: Record<string, unknown> };
      if (typeof used === "number" && typeof size === "number") {
        // The prompt-cache countdown (media/cache.js); updates sent mid-turn leave it out.
        const cache = _meta?.["com.elixpo.crumb/cache"] ?? this.usage?.cache;
        this.usage = { used, size, cache };
        this.post({ type: "usage", used, size, cache });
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
        if (update._meta?.crumb?.revised) {
          this.dropDraft();
          break;
        }
        if (update.sessionUpdate === "agent_message_chunk") {
          const late = nextPromptOf(update._meta);
          if (late && !this.busy && !["off", "0", "false"].includes(process.env.CRUMB_SUGGESTIONS ?? "")) {
            // A model suggestion arrives after the turn has ended: show it now.
            this.post({ type: "suggest", text: late });
          } else {
            this.nextPrompt = late ?? this.nextPrompt;
          }
        }
        // A correction replaces the answer (dropped by `revised` just before),
        // so it comes without the label other editors show.
        const corrected = update._meta?.crumb?.corrected;
        const raw = typeof corrected === "string" ? corrected : (update.content as TextContent | undefined)?.text;
        const replayed = raw && update.sessionUpdate === "user_message_chunk" ? replayedUserMessage(raw) : undefined;
        const text = replayed ? replayed.text : raw;
        const attachments = replayed?.files.length ? replayed.files.map((label) => ({ label })) : undefined;
        if (text) {
          const kind = CHUNK_KINDS[update.sessionUpdate as keyof typeof CHUNK_KINDS];
          let id: number | undefined;
          if (kind === "user") {
            const last = this.transcript[this.transcript.length - 1];
            id = last?.type === "chunk" && last.kind === "user" ? last.id! : this.nextMessage++;
            this.sentTexts.set(id, (this.sentTexts.get(id) ?? "") + text);
          }
          this.post({ type: "chunk", kind, text, id, attachments });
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
          detail: update._meta?.crumb?.detail,
          description: stepDescription(update),
          output: content ? toolOutput(content) : undefined,
          files: files.length ? [...new Set(files)] : undefined,
          diffs: content && toolDiffs(content),
          agents: toolAgents(update),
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
    const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
    const styles = ["chat.css", "approvals.css", "plan.css", "ui.css", "theme.css", "steps.css", "memorymap.css", "cache.css", "composer.css", "status.css"]
      .map((file) => `<link rel="stylesheet" href="${uri(file)}">`)
      .join("\n");
    const scripts = ["icons.js", "composer.js", "keys.js", "suggest.js", "links.js", "markdown.js", "highlight.js", "steps.js", "status.js", "recovery.js", "pickers.js", "tools.js", "preview.js", "confirm.js", "context.js", "inlineMentions.js", "chat.js", "title.js", "ask.js", "approvals.js", "plan.js", "commands.js", "mentions.js", "panels.js", "agents.js", "memorymap.js", "history.js", "cache.js"]
      .map((file) => `<script nonce="${nonce}" src="${uri(file)}"></script>`)
      .join("\n");
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join("; ");
    const icon = (paths: string) =>
      `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">${paths}</svg>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${styles}
<title>Crumb</title>
</head>
<body data-panda="${uri("icon.png")}">
<header id="chatHeader" hidden>
<button type="button" class="icon" id="back" title="Back to start" aria-label="Back to start">${icon('<path d="M13 8H3M7 4 3 8l4 4"/>')}</button>
<button type="button" id="chatName" title="Rename chat"></button>
<span id="chatLines" title="Lines added and removed in this chat" hidden></span>
<button type="button" class="icon" id="chatPin" title="Pin chat" aria-label="Pin chat" aria-pressed="false">${icon('<path d="M9.500 2 14 6.500M10.500 3 7 6.500 4 7l5 5 .5-3L13 5.500M6.500 9.500 2 14"/>')}</button>
</header>
<main id="log" aria-live="polite"></main>
<form id="composer">
<textarea id="input" rows="1" placeholder="Ask Crumb anything, @ for files, / for commands" aria-label="Message"></textarea>
<div class="actions composer-context" role="group" aria-label="Context">
<button type="button" class="icon" id="attach" title="Add context: files, the selection, images" aria-label="Add context">${icon('<path d="M8 3v10M3 8h10"/>')}</button>
<button type="button" class="icon" id="slash" title="Commands (/)" aria-label="Commands">${icon('<rect x="2.500" y="2.500" width="11" height="11" rx="2.500"/><path d="M9.500 5 6.500 11"/>')}</button>
<span class="file-chip" id="activeFileChip" hidden><button type="button" class="file-chip-toggle" id="activeFile" aria-pressed="false"></button><button type="button" class="chip-remove" id="activeFileRemove" hidden>${icon('<path d="m4 4 8 8M12 4l-8 8"/>')}</button></span>
<div class="chips" id="contextChips"></div>
<span class="spacer"></span>
<button type="button" class="labelled" id="agentMap" title="Agent map: Crumb and the helpers it started" aria-label="Agent map">${icon('<circle cx="8" cy="3.500" r="1.800"/><circle cx="3.500" cy="12" r="1.800"/><circle cx="12.500" cy="12" r="1.800"/><path d="M7.100 5.100 4.400 10.400M8.900 5.100l2.700 5.300M5.300 12h5.400"/>')}<span>Agents</span></button>
<button type="button" class="labelled" id="memoryMap" title="Memory map" aria-label="Memory map">${icon('<path d="M8 3.500C6.500 1.500 3.500 2.500 4 5c-2.500.5-2.500 4 0 4.500-.5 3 2.500 4.500 4 3 1.500 1.500 4.500 0 4-3 2.500-.5 2.500-4 0-4.500.5-2.500-2.500-3.500-4-1.500ZM8 3.500v9"/>')}<span>Memory</span></button>
<button type="button" class="labelled" id="configure" title="Configure tools" aria-label="Configure tools">${icon('<path d="M2 5h7m3 0h2M2 11h2m3 0h7M10.500 3.500v3M5.500 9.500v3"/>')}<span>Tools</span></button>
<span id="footerSlot" class="footer-slot"></span>
<span id="usage" hidden><svg viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="15.9"/><circle class="ring-fill" cx="18" cy="18" r="15.9" pathLength="100"/></svg><span></span></span>
</div>
<div class="actions composer-run" role="group" aria-label="Run settings">
<div id="permission"></div>
<div id="pickers" hidden></div>
<div id="tuning"></div>
<span class="spacer"></span>
<button type="button" class="icon" id="stop" title="Stop Crumb (Esc)" aria-label="Stop, shortcut Escape" aria-keyshortcuts="Escape" hidden><kbd class="stop-key">Esc</kbd><span class="stop-word">Stop</span>${icon('<rect x="5" y="5" width="6" height="6" fill="currentColor"/>')}</button>
<span class="send-split">
<button type="submit" class="icon" id="send" title="Send (Enter)&#10;While Crumb works: Enter steers, Alt+Enter queues" aria-label="Send">${icon('<path d="M8 13V3M4 7l4-4 4 4"/>')}</button>
<button type="button" class="icon" id="sendMore" title="Send options" aria-label="Send options">${icon('<path d="m4 6 4 4 4-4"/>')}</button>
</span>
</div>
</form>
${scripts}
</body>
</html>`;
  }
}

function toolDiffs(content: ToolCallContent[]): { path: string; oldText?: string; newText: string }[] | undefined {
  const diffs = content.flatMap((block) => {
    const { type, path, oldText, newText } = block as { type: string; path?: string; oldText?: string; newText?: string };
    const fits = (oldText?.length ?? 0) + (newText?.length ?? 0) <= MAX_TOOL_OUTPUT * 5;
    return type === "diff" && path && typeof newText === "string" && fits ? [{ path, oldText, newText }] : [];
  });
  return diffs.length ? diffs : undefined;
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

/** `crumb.recoverAfterCrash`: bring the active session back after a crash. */
function recoveryEnabled(): boolean {
  return vscode.workspace.getConfiguration("crumb").get<boolean>("recoverAfterCrash", true);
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
  return randomBytes(24).toString("base64url");
}

/** A step's description from Crumb, on one line, when it sent one. */
function stepDescription(update: SessionUpdate): string | undefined {
  const value = update._meta?.[STEP_DESCRIPTION];
  return typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ") : undefined;
}

/** Lines the editor's main selection covers; a selection ending at a line's start leaves that line out. */
function selectedLineCount(editor: vscode.TextEditor | undefined): number {
  const selection = editor?.selection;
  if (!selection || selection.isEmpty) {
    return 0;
  }
  const last = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line - 1 : selection.end.line;
  return last - selection.start.line + 1;
}
