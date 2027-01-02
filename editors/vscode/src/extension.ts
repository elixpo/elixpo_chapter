import * as vscode from "vscode";
import { ChatViewProvider, crumbCommand } from "./chatView";
import { Customizations } from "./customize";
import { LanguageModels } from "./models";
import { activeEditor, fileItem, selectionItem } from "./context";
import { CheckpointsView } from "./checkpointsView";
import { RunningView } from "./runningView";
import { InlineAsk } from "./inlineAsk";
import { SessionUriHandler, resumePendingLink } from "./sessionLinks";
import { DiscordInbox } from "./discordInbox";
import { MemoryView } from "./memoryView";

/** The chat, so `deactivate` can mark a clean shutdown. */
let activeChat: ChatViewProvider | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel("Crumb");
  const chat = new ChatViewProvider(context, log);
  activeChat = chat;
  const inlineAsk = new InlineAsk(chat);
  const customizations = new Customizations(
    () => chat.root,
    (text) => chat.send(text),
    context.extensionUri,
    chat,
  );
  const models = new LanguageModels(() => chat.root, context.extensionUri, chat);
  context.subscriptions.push(
    vscode.commands.registerCommand("crumb.history", () => chat.openHistory()),
    log,
    inlineAsk,
    chat,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chat, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("crumb.newSession", () => chat.newSession()),
    vscode.commands.registerCommand("crumb.focusChat", () => chat.reveal()),
    vscode.commands.registerCommand("crumb.resumeSession", () => chat.resumeSession()),
    vscode.commands.registerCommand("crumb.cancel", () => chat.cancel()),
    vscode.commands.registerCommand("crumb.cycleMode", () => chat.cycleMode()),
    vscode.commands.registerCommand("crumb.signIn", () => chat.signIn()),
    vscode.commands.registerCommand("crumb.selectFolder", () => chat.selectFolder()),
    vscode.commands.registerCommand("crumb.showLog", () => log.show()),
    vscode.commands.registerCommand("crumb.addSelection", () => addSelection(chat)),
    vscode.commands.registerCommand("crumb.addFile", (uri?: vscode.Uri, uris?: vscode.Uri[]) => addFiles(chat, uri, uris)),
    vscode.commands.registerCommand("crumb.showTasks", () => chat.showTasks()),
    vscode.commands.registerCommand("crumb.newChatEditor", () => {
      chat.newSession();
      return chat.openInEditor();
    }),
    vscode.commands.registerCommand("crumb.newChatWindow", () => {
      chat.newSession();
      return chat.openInEditor(true);
    }),
    vscode.commands.registerCommand("crumb.moveToEditor", () => chat.openInEditor()),
    vscode.commands.registerCommand("crumb.moveToWindow", () => chat.openInEditor(true)),
    vscode.commands.registerCommand("crumb.newTerminalSession", () =>
      vscode.window.createTerminal({ name: "Crumb", shellPath: crumbCommand() }).show(),
    ),
    vscode.commands.registerCommand("crumb.openCustomizations", () => customizations.show()),
    vscode.commands.registerCommand("crumb.account", () => customizations.show("account")),
    vscode.commands.registerCommand("crumb.manageModels", () => models.show()),
    vscode.commands.registerCommand("crumb.openSettings", () =>
      vscode.commands.executeCommand("workbench.action.openSettings", "@ext:elixpo.crumb-agent"),
    ),
    vscode.commands.registerCommand("crumb.showRunning", () => chat.openPanel("running")),
    vscode.commands.registerCommand("crumb.showMemory", () => chat.openPanel("memory")),
    new CheckpointsView(chat, log),
    new RunningView(chat, log).register(),
    vscode.commands.registerCommand("crumb.askSelection", () => inlineAsk.start()),
    vscode.commands.registerCommand("crumb.continueInTerminal", () => chat.continueInTerminal()),
    vscode.window.registerUriHandler(new SessionUriHandler(context, chat, log)),
    new DiscordInbox(context, chat, log).register(),
    new MemoryView(chat, log),
  );
  // After a crash or an unexpected exit, reopen the chat on the session that
  // was active; the session itself reopens once the view is ready.
  const recovering = chat.planRecovery();
  if (recovering || vscode.workspace.getConfiguration("crumb").get<boolean>("openOnStartup")) {
    void vscode.commands.executeCommand("crumb.chat.focus");
  }
  // A session link that opened this window's folder continues here.
  void resumePendingLink(context, chat).catch((error: unknown) => log.appendLine(String(error)));
}

async function addSelection(chat: ChatViewProvider): Promise<void> {
  const item = selectionItem(activeEditor());
  if (typeof item === "string") {
    void vscode.window.showWarningMessage(item);
    return;
  }
  chat.attachments.add(item);
  await chat.reveal();
}

/** From the explorer (one or more files), an editor tab, or the palette. */
async function addFiles(chat: ChatViewProvider, uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
  const targets = uris?.length ? uris : uri instanceof vscode.Uri ? [uri] : [];
  if (!targets.length && vscode.window.activeTextEditor) {
    targets.push(vscode.window.activeTextEditor.document.uri);
  }
  if (!targets.length) {
    void vscode.window.showWarningMessage("Open or select a file to attach it to Crumb.");
    return;
  }
  let added = 0;
  for (const target of targets) {
    const item = await fileItem(target);
    if (typeof item === "string") {
      void vscode.window.showWarningMessage(item);
    } else {
      chat.attachments.add(item);
      added++;
    }
  }
  if (added) {
    await chat.reveal();
  }
}

export function deactivate(): void {
  // A normal exit: the next start does not recover. A turn still running stays
  // marked as cut off. The provider is disposed with the subscriptions, which stops crumb.
  activeChat?.shutdown();
  activeChat = undefined;
}
