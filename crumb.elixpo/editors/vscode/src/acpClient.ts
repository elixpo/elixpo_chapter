// A small client for the Agent Client Protocol that `crumb acp` speaks:
// newline-delimited JSON-RPC 2.0 over the child's stdin and stdout.

import { ChildProcessWithoutNullStreams, spawn } from "child_process";

/** The ACP version this extension was written against. */
export const PROTOCOL_VERSION = 1;

export interface TextContent {
  type: string;
  text?: string;
}

/** A prompt content block Crumb accepts (see `prompt_text` in acp.rs). */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string }
  | { type: "resource"; resource: { uri: string; text: string; mimeType?: string } };

/** One `content` entry of a tool call: text output or a file diff. */
export interface ToolCallContent {
  type: string;
  content?: TextContent;
  path?: string;
  oldText?: string | null;
  newText?: string;
}

export interface ToolCallLocation {
  path: string;
  line?: number;
}

/** One value of a `select` session config option. */
export interface ConfigOptionValue {
  value: string;
  name: string;
  description?: string;
  _meta?: unknown;
}

/** A named group of values of a `select` session config option. */
export interface ConfigOptionGroup {
  group: string;
  name: string;
  options: ConfigOptionValue[];
}

/** A session config option, such as the mode, model or reasoning effort. */
export interface ConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: string;
  currentValue: unknown;
  options?: (ConfigOptionValue | ConfigOptionGroup)[];
}

export interface SessionMode {
  id: string;
  name: string;
  description?: string;
}

/** The session modes an agent offers (ACP `modes`). */
export interface SessionModeState {
  currentModeId: string;
  availableModes: SessionMode[];
}

/** The `session/new` result. Older Crumb versions send only the id. */
export interface NewSessionResult {
  sessionId: string;
  modes?: SessionModeState | null;
  configOptions?: ConfigOption[] | null;
}

/** What `session/resume` and `session/load` answer: the session's modes and options, when Crumb offers them. */
export type SessionSetup = Omit<NewSessionResult, "sessionId">;

/** The `update` of a `session/update` notification. */
export interface SessionUpdate {
  sessionUpdate: string;
  currentModeId?: string;
  configOptions?: ConfigOption[];
  content?: TextContent | ToolCallContent[];
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  rawInput?: unknown;
  locations?: ToolCallLocation[];
  _meta?: { crumb?: { detail?: string; revised?: boolean; corrected?: unknown }; [NEXT_PROMPT]?: unknown; [STEP_DESCRIPTION]?: unknown };
}

/**
 * The next-prompt contract: `crumb acp` may set `_meta["com.elixpo.crumb/nextPrompt"]`
 * to a short string, on the `session/prompt` response or on the turn's last
 * `agent_message_chunk`. The chat shows it as the message box's placeholder,
 * for Tab to take. The response's value wins; a missing or empty value means
 * no suggestion from Crumb.
 */
export const NEXT_PROMPT = "com.elixpo.crumb/nextPrompt";
/** A step's description, in the model's words: "Run the unit tests". */
export const STEP_DESCRIPTION = "com.elixpo.crumb/description";

/** A usable suggestion from a `_meta` object, if it holds one. */
export function nextPromptOf(meta: unknown): string | undefined {
  const value = meta && typeof meta === "object" ? (meta as Record<string, unknown>)[NEXT_PROMPT] : undefined;
  if (typeof value !== "string") {
    return undefined;
  }
  // One line, and short enough for the box.
  const line = value.split(/\r?\n/)[0].trim();
  return line ? line.slice(0, 200) : undefined;
}

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface PermissionRequest {
  sessionId: string;
  toolCall: SessionUpdate;
  options: PermissionOption[];
}

/** The editor's answer: an offered option, or `undefined` to cancel. */
export type PermissionAnswer = string | undefined;

export interface AuthMethod {
  id: string;
  name: string;
  description?: string;
}

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities?: { loadSession?: boolean; _meta?: Record<string, unknown> };
  agentInfo?: { name?: string; title?: string; version?: string };
  authMethods?: AuthMethod[];
}

/** One entry of a `session/list` result. */
export interface SessionInfo {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
}

export interface AgentHandlers {
  update(sessionId: string, update: SessionUpdate): void;
  requestPermission(request: PermissionRequest): Promise<PermissionAnswer>;
  /** The agent's `ask_user` question; `undefined` dismisses it. */
  ask?(params: unknown): Promise<unknown>;
  log(line: string): void;
  exited(reason: string): void;
  /** Crumb's own `_`-prefixed notifications, such as `_crumb/discord/drafts_changed`. */
  extensionNotification?(method: string, params: unknown): void;
  /**
   * Opts in to turns Crumb starts itself (`_crumb/turn_started` …
   * `_crumb/turn_finished`); set only when `extensionNotification` shows them.
   */
  agentTurns?: boolean;
  /**
   * Opts in to `_crumb/retry` while Crumb retries an unreachable model; set
   * only when `extensionNotification` shows them.
   */
  retries?: boolean;
}

export class AgentError extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
  }
}

const METHOD_NOT_FOUND = -32601;

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

interface Message {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export class AgentConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private stdout = "";
  private stderr = "";
  private closed = false;
  private loadSessions = false;

  constructor(
    command: string,
    cwd: string,
    private readonly handlers: AgentHandlers,
  ) {
    this.child = spawn(command, ["acp"], {
      cwd,
      // VS Code runs the extension only in folders the user trusts. The
      // parent pid lets `crumb acp` stop when this extension host dies, even
      // if its stdin stays open; older builds ignore the variable.
      env: { ...process.env, CRUMB_TRUSTED_WORKSPACE: cwd, CRUMB_ACP_PARENT_PID: String(process.pid) },
      stdio: "pipe",
      windowsHide: true,
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.readStdout(chunk));
    this.child.stderr.on("data", (chunk: string) => this.readStderr(chunk));
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      this.notFound = error.code === "ENOENT";
      this.close(
        this.notFound
          ? `Crumb was not found at "${command}". Install Crumb, or set crumb.path to the crumb executable.`
          : `Crumb could not start: ${error.message}`,
      );
    });
    this.child.on("exit", (code, signal) => {
      this.close(signal ? `Crumb stopped (${signal}).` : `Crumb exited with code ${code ?? "?"}.`);
    });
    // A write after the child is gone must not crash the extension host.
    this.child.stdin.on("error", () => undefined);
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** Whether the crumb executable could not be found. */
  notFound = false;

  async initialize(version: string): Promise<InitializeResult> {
    const result = (await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        _meta: {
          ...(this.handlers.ask ? { "com.elixpo.crumb/ask": true } : {}),
          // Turns Crumb starts itself after a sub-agent reports; older crumbs ignore it.
          ...(this.handlers.agentTurns ? { "com.elixpo.crumb/delegation": true } : {}),
          // `_crumb/retry` while Crumb retries an unreachable model; older crumbs ignore it.
          ...(this.handlers.retries ? { "com.elixpo.crumb/retry": true } : {}),
        },
      },
      clientInfo: { name: "crumb-vscode", title: "Crumb for VS Code", version },
    })) as InitializeResult;
    if (result.protocolVersion !== PROTOCOL_VERSION) {
      throw new AgentError(
        `This crumb speaks ACP version ${result.protocolVersion}; the extension needs version ${PROTOCOL_VERSION}. Update Crumb or the extension.`,
        0,
      );
    }
    this.loadSessions = result.agentCapabilities?.loadSession === true;
    return result;
  }

  /** Whether the agent replays a session's conversation on `session/load`. */
  get canLoadSessions(): boolean {
    return this.loadSessions;
  }

  /** Runs one of the agent's sign-in methods. */
  async authenticate(methodId: string): Promise<void> {
    await this.request("authenticate", { methodId });
  }

  async newSession(cwd: string, meta?: Record<string, unknown>): Promise<NewSessionResult> {
    return (await this.request("session/new", { cwd, mcpServers: [], _meta: meta })) as NewSessionResult;
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.request("session/set_mode", { sessionId, modeId });
  }

  /** Sets a `select` config option and returns every option's new state. */
  async setConfigOption(sessionId: string, configId: string, value: string): Promise<ConfigOption[] | undefined> {
    const result = (await this.request("session/set_config_option", { sessionId, configId, value })) as {
      configOptions?: ConfigOption[];
    };
    return result.configOptions;
  }

  async prompt(sessionId: string, prompt: ContentBlock[]): Promise<string> {
    return (await this.promptTurn(sessionId, prompt)).stopReason;
  }

  /** Runs a turn; `meta` is the response's `_meta`, such as a suggested next prompt. */
  async promptTurn(sessionId: string, prompt: ContentBlock[]): Promise<{ stopReason: string; meta?: unknown }> {
    const result = (await this.request("session/prompt", { sessionId, prompt })) as {
      stopReason?: string;
      _meta?: unknown;
    };
    return { stopReason: result?.stopReason ?? "end_turn", meta: result?._meta };
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.request("session/close", { sessionId });
  }

  async listSessions(cwd: string): Promise<SessionInfo[]> {
    const result = (await this.request("session/list", { cwd })) as { sessions?: SessionInfo[] };
    return result.sessions ?? [];
  }

  /** Opens a session; its conversation arrives as `session/update`s first. */
  async loadSession(sessionId: string, cwd: string): Promise<SessionSetup> {
    return ((await this.request("session/load", { sessionId, cwd, mcpServers: [] })) ?? {}) as SessionSetup;
  }

  async resumeSession(sessionId: string, cwd: string): Promise<SessionSetup> {
    return ((await this.request("session/resume", { sessionId, cwd, mcpServers: [] })) ?? {}) as SessionSetup;
  }

  /** A Crumb extension request, such as `_crumb/checkpoints`. */
  extension(method: `_${string}`, params: unknown): Promise<unknown> {
    return this.request(method, params);
  }

  /** Calls one of Crumb's `_`-prefixed extension methods. */
  extensionRequest(method: string, params: unknown): Promise<unknown> {
    if (!method.startsWith("_")) {
      return Promise.reject(new AgentError(`not an extension method: ${method}`, 0));
    }
    return this.request(method, params);
  }

  dispose(): void {
    if (!this.closed) {
      this.child.kill();
    }
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new AgentError("Crumb is not running.", 0));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.closed) {
      this.write({ jsonrpc: "2.0", method, params });
    }
  }

  private write(message: Message): void {
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  private readStdout(chunk: string): void {
    this.stdout += chunk;
    let newline = this.stdout.indexOf("\n");
    while (newline >= 0) {
      const line = this.stdout.slice(0, newline).trim();
      this.stdout = this.stdout.slice(newline + 1);
      if (line) {
        this.receive(line);
      }
      newline = this.stdout.indexOf("\n");
    }
  }

  private readStderr(chunk: string): void {
    this.stderr += chunk;
    const lines = this.stderr.split("\n");
    this.stderr = lines.pop() ?? "";
    for (const line of lines) {
      this.handlers.log(line);
    }
  }

  private receive(line: string): void {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      this.handlers.log(`ignored a line that is not JSON: ${line.slice(0, 200)}`);
      return;
    }
    if (message.method !== undefined) {
      if (message.id !== undefined && message.id !== null) {
        void this.answer(message.id, message.method, message.params);
      } else if (message.method === "session/update") {
        const params = message.params as { sessionId: string; update: SessionUpdate };
        this.handlers.update(params.sessionId, params.update);
      } else if (message.method.startsWith("_")) {
        this.handlers.extensionNotification?.(message.method, message.params);
      }
      return;
    }
    if (typeof message.id !== "number") {
      return;
    }
    const pending = this.pending.get(message.id);
    if (!pending) {
      return;
    }
    this.pending.delete(message.id);
    if (message.error) {
      pending.reject(new AgentError(message.error.message ?? "Crumb reported an error.", message.error.code ?? 0));
    } else {
      pending.resolve(message.result ?? {});
    }
  }

  /** Requests from Crumb to the editor. */
  private async answer(id: number | string, method: string, params: unknown): Promise<void> {
    if (method === "_crumb/ask" && this.handlers.ask) {
      const result = await this.handlers.ask(params).catch(() => undefined);
      if (!this.closed) {
        this.write({ jsonrpc: "2.0", id, result: result ?? {} });
      }
      return;
    }
    if (method !== "session/request_permission") {
      this.write({
        jsonrpc: "2.0",
        id,
        error: { code: METHOD_NOT_FOUND, message: `method not found: ${method}` },
      });
      return;
    }
    let choice: PermissionAnswer;
    try {
      choice = await this.handlers.requestPermission(params as PermissionRequest);
    } catch {
      choice = undefined;
    }
    const outcome = choice === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: choice };
    if (!this.closed) {
      this.write({ jsonrpc: "2.0", id, result: { outcome } });
    }
  }

  private close(reason: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.stderr) {
      this.handlers.log(this.stderr);
      this.stderr = "";
    }
    const error = new AgentError(reason, 0);
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
    this.handlers.exited(reason);
  }
}
