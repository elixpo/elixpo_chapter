// The Discord inbox: the owner's pending Discord drafts from `crumb discord
// serve`, shown in a "Discord" view in the Crumb sidebar. Each draft opens as
// a card with Approve, Edit and Reject. These are the owner's own choices, the
// same as `/discord approve` in the terminal; Crumb posts through its audited
// path with no mentions. The view exists only when `crumb acp` advertises the
// `_crumb/discord/*` methods (#572).

import * as vscode from "vscode";
import { AgentConnection, InitializeResult } from "./acpClient";

/** The `agentCapabilities._meta` key `crumb acp` sets for the methods. */
export const CAPABILITY = "com.elixpo.crumb/discord-drafts";
const CHANGED = "_crumb/discord/drafts_changed";
/** The context key the view and its commands are shown under. */
const CONTEXT_KEY = "crumb.discordDrafts";
const VIEW_ID = "crumb.discord";
/** Discord rejects longer messages; `crumb acp` checks it too. */
const MAX_MESSAGE_CHARS = 2000;

/** One draft, as `_crumb/discord/drafts` lists it. */
export interface DiscordDraft {
  id: string;
  server: string;
  channel: string;
  author: string;
  preview: string;
  text: string;
  /** Unix milliseconds. */
  expiresAt: number;
  link?: string;
}

/** Where drafts come from and where decisions go. */
export interface DraftSource {
  list(): Promise<DiscordDraft[]>;
  approve(id: string): Promise<void>;
  edit(id: string, text: string): Promise<void>;
  reject(id: string): Promise<void>;
}

/** The part of the chat view the inbox needs: the shared `crumb acp`. */
export interface AgentHost {
  connect(): Promise<AgentConnection>;
  onDidChangeAgent: vscode.Event<{ connection: AgentConnection; info: InitializeResult } | undefined>;
  onAgentNotification: vscode.Event<{ method: string; params: unknown }>;
}

export function supportsDiscordDrafts(info: InitializeResult): boolean {
  return info.agentCapabilities?._meta?.[CAPABILITY] === true;
}

/** The `_crumb/discord/*` methods of one `crumb acp` connection. */
export function acpDraftSource(connection: AgentConnection): DraftSource {
  return {
    list: async () => {
      const result = (await connection.extensionRequest("_crumb/discord/drafts", {})) as { drafts?: DiscordDraft[] };
      return Array.isArray(result.drafts) ? result.drafts : [];
    },
    approve: async (id) => {
      await connection.extensionRequest("_crumb/discord/approve", { id });
    },
    edit: async (id, text) => {
      await connection.extensionRequest("_crumb/discord/edit", { id, text });
    },
    reject: async (id) => {
      await connection.extensionRequest("_crumb/discord/reject", { id });
    },
  };
}

/** Messages the inbox posts to the draft card. */
type ToCard =
  | { type: "draft"; draft: DiscordDraft; expires: string; editing: boolean; maxChars: number }
  | { type: "busy"; busy: boolean }
  | { type: "outcome"; text: string; failed: boolean };

/** Messages the draft card posts to the inbox. */
type FromCard =
  | { type: "ready" }
  | { type: "approve"; id: string }
  | { type: "edit"; id: string; text: string }
  | { type: "reject"; id: string }
  | { type: "openLink"; id: string };

export class DiscordInbox implements vscode.TreeDataProvider<DiscordDraft>, vscode.Disposable {
  private source?: DraftSource;
  private drafts: DiscordDraft[] = [];
  /** Ids already seen, so only new drafts raise a notification. */
  private seen?: Set<string>;
  private view?: vscode.TreeView<DiscordDraft>;
  private card?: DraftCard;
  private refreshing = false;
  private refreshAgain = false;
  private readonly treeChanged = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  readonly onDidChangeTreeData = this.treeChanged.event;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly host: AgentHost,
    private readonly log: vscode.OutputChannel,
  ) {}

  /** Creates the view and commands and follows the chat's `crumb acp`. */
  register(): this {
    this.view = vscode.window.createTreeView(VIEW_ID, { treeDataProvider: this });
    const command = (name: string, run: (draft?: DiscordDraft | string) => unknown) =>
      vscode.commands.registerCommand(name, run);
    this.disposables.push(
      this.view,
      this.treeChanged,
      this.host.onDidChangeAgent((agent) => {
        const supported = agent !== undefined && supportsDiscordDrafts(agent.info);
        this.attach(supported ? acpDraftSource(agent.connection) : undefined);
      }),
      this.host.onAgentNotification(({ method }) => {
        if (method === CHANGED) {
          void this.refresh();
        }
      }),
      command("crumb.discord.show", () => this.show()),
      command("crumb.discord.refresh", () => this.refresh()),
      command("crumb.discord.open", (draft) => this.open(idOf(draft), false)),
      command("crumb.discord.approve", (draft) => this.approveFromList(idOf(draft))),
      command("crumb.discord.edit", (draft) => this.open(idOf(draft), true)),
      command("crumb.discord.reject", (draft) => this.reject(idOf(draft))),
    );
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, false);
    return this;
  }

  getTreeItem(draft: DiscordDraft): vscode.TreeItem {
    const item = new vscode.TreeItem(`${draft.author} in #${draft.channel}`);
    item.id = draft.id;
    item.description = draft.preview;
    // A plain string, so names and text are never read as Markdown.
    item.tooltip = `${draft.server} › #${draft.channel}\n${draft.author} asked. ${expiresLabel(draft.expiresAt)}\n\n${draft.text}`;
    item.iconPath = new vscode.ThemeIcon("comment-draft");
    item.contextValue = "discordDraft";
    item.command = { command: "crumb.discord.open", title: "Open Draft", arguments: [draft.id] };
    return item;
  }

  getChildren(element?: DiscordDraft): DiscordDraft[] {
    return element ? [] : this.drafts;
  }

  dispose(): void {
    this.card?.dispose();
    for (const disposable of this.disposables.splice(0)) {
      disposable.dispose();
    }
  }

  /** Starts Crumb if needed, then shows the view, or says why it cannot. */
  private async show(): Promise<void> {
    try {
      await this.host.connect();
    } catch (error) {
      void vscode.window.showErrorMessage(describe(error));
      return;
    }
    if (!this.source) {
      void vscode.window.showInformationMessage(
        "This Crumb has no Discord bot set up. Run \"crumb discord setup\" in a terminal, then restart Crumb.",
      );
      return;
    }
    await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
  }

  private attach(source: DraftSource | undefined): void {
    this.source = source;
    this.seen = undefined;
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, source !== undefined);
    if (source) {
      void this.refresh();
    } else {
      this.setDrafts([]);
      this.card?.dispose();
    }
  }

  /** Reloads the drafts. Overlapping calls fold into one more reload. */
  private async refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return;
    }
    this.refreshing = true;
    try {
      do {
        this.refreshAgain = false;
        const source = this.source;
        if (!source) {
          return;
        }
        const drafts = await source.list();
        if (source === this.source) {
          this.setDrafts(drafts);
        }
      } while (this.refreshAgain);
    } catch (error) {
      this.log.appendLine(`Discord drafts: ${describe(error)}`);
    } finally {
      this.refreshing = false;
    }
  }

  private setDrafts(drafts: DiscordDraft[]): void {
    const fresh = this.seen ? drafts.filter((draft) => !this.seen?.has(draft.id)) : [];
    this.seen = new Set(drafts.map((draft) => draft.id));
    this.drafts = drafts;
    this.treeChanged.fire();
    if (this.view) {
      this.view.badge = drafts.length
        ? { value: drafts.length, tooltip: `${drafts.length} Discord ${drafts.length === 1 ? "draft" : "drafts"} waiting` }
        : undefined;
    }
    this.card?.refresh(drafts);
    if (fresh.length && !this.view?.visible) {
      void this.announce(fresh);
    }
  }

  private async announce(fresh: DiscordDraft[]): Promise<void> {
    const first = fresh[0];
    const text =
      fresh.length === 1
        ? `Crumb drafted a Discord reply to ${first.author} in #${first.channel}.`
        : `Crumb drafted ${fresh.length} Discord replies.`;
    if ((await vscode.window.showInformationMessage(text, "Show")) === "Show") {
      await vscode.commands.executeCommand(`${VIEW_ID}.focus`);
      if (fresh.length === 1) {
        this.open(first.id, false);
      }
    }
  }

  private draft(id: string | undefined): DiscordDraft | undefined {
    return this.drafts.find((draft) => draft.id === id);
  }

  private open(id: string | undefined, editing: boolean): void {
    const draft = this.draft(id);
    if (!draft) {
      return;
    }
    if (!this.card || this.card.isDisposed) {
      this.card = new DraftCard(this.context, (message) => this.fromCard(message));
    }
    this.card.show(draft, editing);
  }

  /** Approving from the list shows the full text first; the card already does. */
  private async approveFromList(id: string | undefined): Promise<void> {
    const draft = this.draft(id);
    if (!draft) {
      return;
    }
    const picked = await vscode.window.showWarningMessage(
      `Post this reply to ${draft.author} in #${draft.channel} (${draft.server})?`,
      { modal: true, detail: draft.text },
      "Approve",
    );
    if (picked === "Approve") {
      await this.decide(draft, "Posted.", (source) => source.approve(draft.id));
    }
  }

  private async reject(id: string | undefined): Promise<void> {
    const draft = this.draft(id);
    if (!draft) {
      return;
    }
    const picked = await vscode.window.showWarningMessage(
      `Reject the reply to ${draft.author} in #${draft.channel}?`,
      { modal: true, detail: "The draft is dropped and nothing is posted." },
      "Reject",
    );
    if (picked === "Reject") {
      await this.decide(draft, "Rejected. Nothing was posted.", (source) => source.reject(draft.id));
    }
  }

  private async fromCard(message: FromCard): Promise<void> {
    const draft = "id" in message ? this.draft(message.id) : undefined;
    switch (message.type) {
      case "ready":
        break;
      case "approve":
        if (draft) {
          await this.decide(draft, "Posted.", (source) => source.approve(draft.id));
        }
        break;
      case "edit": {
        const text = message.text.trim();
        if (draft && text && text.length <= MAX_MESSAGE_CHARS) {
          await this.decide(draft, "Posted with your edit.", (source) => source.edit(draft.id, text));
        }
        break;
      }
      case "reject":
        await this.reject(draft?.id);
        break;
      case "openLink":
        if (draft?.link && /^https:\/\/([a-z0-9-]+\.)*discord\.com\//i.test(draft.link)) {
          void vscode.env.openExternal(vscode.Uri.parse(draft.link));
        }
        break;
    }
  }

  private async decide(draft: DiscordDraft, outcome: string, act: (source: DraftSource) => Promise<void>): Promise<void> {
    const source = this.source;
    if (!source) {
      return;
    }
    const card = this.card?.shows(draft.id) ? this.card : undefined;
    card?.post({ type: "busy", busy: true });
    try {
      await act(source);
      // The panel may show another draft by now.
      if (card?.shows(draft.id)) {
        card.settle(outcome, false);
      }
    } catch (error) {
      const message = describe(error);
      if (card?.shows(draft.id)) {
        card.settle(message, true);
      }
      void vscode.window.showErrorMessage(`Discord draft: ${message}`);
    } finally {
      if (card?.shows(draft.id)) {
        card.post({ type: "busy", busy: false });
      }
      await this.refresh();
    }
  }
}

/** The webview card for one draft. */
class DraftCard implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private draft?: DiscordDraft;
  private editing = false;
  /** Set once the draft left the list, so the card keeps its outcome. */
  private settled = false;
  private ready = false;
  isDisposed = false;

  constructor(
    context: vscode.ExtensionContext,
    private readonly receive: (message: FromCard) => Promise<void>,
  ) {
    const media = vscode.Uri.joinPath(context.extensionUri, "media");
    this.panel = vscode.window.createWebviewPanel("crumb.discordDraft", "Discord draft", vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    this.panel.iconPath = vscode.Uri.joinPath(media, "crumb.svg");
    this.panel.webview.html = cardHtml(this.panel.webview, media);
    this.panel.webview.onDidReceiveMessage((message: FromCard) => {
      if (message.type === "ready") {
        this.ready = true;
        this.render();
      }
      void this.receive(message);
    });
    this.panel.onDidDispose(() => {
      this.isDisposed = true;
    });
  }

  shows(id: string): boolean {
    return !this.isDisposed && this.draft?.id === id;
  }

  show(draft: DiscordDraft, editing: boolean): void {
    this.draft = draft;
    this.editing = editing;
    this.settled = false;
    this.panel.title = `Draft for ${draft.author}`;
    this.render();
    this.panel.reveal();
  }

  /** Keeps the card's draft current; a decided or expired draft stays with its outcome. */
  refresh(drafts: DiscordDraft[]): void {
    if (this.isDisposed || !this.draft || this.settled) {
      return;
    }
    const current = drafts.find((draft) => draft.id === this.draft?.id);
    if (current) {
      this.draft = current;
      return;
    }
    this.settle("This draft is no longer waiting.", false);
  }

  /** Shows how the draft ended; a failure leaves it open to try again. */
  settle(text: string, failed: boolean): void {
    this.settled = !failed;
    this.post({ type: "outcome", text, failed });
  }

  post(message: ToCard): void {
    if (!this.isDisposed && this.ready) {
      void this.panel.webview.postMessage(message);
    }
  }

  dispose(): void {
    this.panel.dispose();
  }

  private render(): void {
    if (this.draft) {
      this.post({
        type: "draft",
        draft: this.draft,
        expires: expiresLabel(this.draft.expiresAt),
        editing: this.editing,
        maxChars: MAX_MESSAGE_CHARS,
      });
    }
  }
}

function cardHtml(webview: vscode.Webview, media: vscode.Uri): string {
  const nonce = makeNonce();
  const script = webview.asWebviewUri(vscode.Uri.joinPath(media, "discord.js"));
  const style = webview.asWebviewUri(vscode.Uri.joinPath(media, "discord.css"));
  const csp = ["default-src 'none'", `style-src ${webview.cspSource}`, `script-src 'nonce-${nonce}'`].join("; ");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${style}">
<title>Discord draft</title>
</head>
<body>
<main id="card" aria-live="polite"></main>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

function idOf(draft: DiscordDraft | string | undefined): string | undefined {
  return typeof draft === "string" ? draft : draft?.id;
}

function expiresLabel(expiresAt: number): string {
  const minutes = Math.round((expiresAt - Date.now()) / 60_000);
  if (!Number.isFinite(minutes)) {
    return "";
  }
  if (minutes <= 0) {
    return "Expires now.";
  }
  if (minutes < 60) {
    return `Expires in ${minutes} min.`;
  }
  const hours = Math.round(minutes / 60);
  return `Expires in ${hours} ${hours === 1 ? "hour" : "hours"}.`;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function makeNonce(): string {
  const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let nonce = "";
  for (let index = 0; index < 32; index++) {
    nonce += characters.charAt(Math.floor(Math.random() * characters.length));
  }
  return nonce;
}
