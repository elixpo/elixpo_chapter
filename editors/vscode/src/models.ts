// The Manage Language Models page: what Crumb can use, what each costs, which
// ones the picker lists, and how to connect more.

import { randomBytes } from "crypto";
import * as vscode from "vscode";
import { crumbCommand, describe } from "./chatView";
import type { PickerView } from "./pickers";

/** The chat's side of the page. */
export interface ModelSource {
  models(): PickerView | undefined;
  hiddenModels(): string[];
  setModelHidden(value: string, hidden: boolean): Promise<void>;
  prepare(): Promise<void>;
}

/** The page only names a server; the command stays here. */
const SERVERS: Record<string, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  llamacpp: "llama.cpp",
  vllm: "vLLM",
};

type FromPage =
  | { type: "ready" }
  | { type: "toggle"; value: string; hidden: boolean }
  | { type: "add" }
  | { type: "openConfig" }
  | { type: "close" };

export class LanguageModels {
  private panel?: vscode.WebviewPanel;

  constructor(
    private readonly root: () => string,
    private readonly extensionUri: vscode.Uri,
    private readonly source: ModelSource,
  ) {}

  show(): void {
    if (this.panel) {
      this.panel.reveal();
      void this.refresh();
      return;
    }
    const media = vscode.Uri.joinPath(this.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("crumb.models", "Language Models", vscode.ViewColumn.Active, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    this.panel = panel;
    panel.iconPath = vscode.Uri.joinPath(media, "icon.png");
    panel.onDidDispose(() => (this.panel = undefined));
    panel.webview.onDidReceiveMessage((message: FromPage) =>
      this.receive(message).catch((error: unknown) => void vscode.window.showErrorMessage(describe(error))),
    );
    const webview = panel.webview;
    const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
    const nonce = randomBytes(24).toString("base64url");
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${uri("models.css")}">
<title>Language Models</title>
</head>
<body>
<header>
<input id="search" type="search" placeholder="Type to search..." aria-label="Search models">
<button id="add" type="button">+ Add Models</button>
<button id="config" type="button" class="secondary">Edit agent.json</button>
</header>
<table>
<thead><tr><th><span class="sr">Shown in picker</span></th><th>Name</th><th>Context Size</th><th>Capabilities</th><th>Cost (pollen per 1M tokens)</th></tr></thead>
<tbody id="rows"></tbody>
</table>
<p id="empty" hidden></p>
<script nonce="${nonce}" src="${uri("models.js")}"></script>
</body>
</html>`;
  }

  private async refresh(): Promise<void> {
    await this.source.prepare();
    const hidden = new Set(this.source.hiddenModels());
    const models = (this.source.models()?.choices ?? [])
      .filter((choice) => !choice.meta?.pack)
      .map((choice) => ({
        value: choice.value,
        name: choice.name,
        provider: choice.meta?.provider ?? choice.description ?? "Models",
        meta: choice.meta ?? {},
        hidden: hidden.has(choice.value),
      }));
    void this.panel?.webview.postMessage({ models, current: this.source.models()?.value });
  }

  private async receive(message: FromPage): Promise<void> {
    switch (message.type) {
      case "ready":
        await this.refresh();
        return;
      case "close":
        this.panel?.dispose();
        return;
      case "toggle":
        await this.source.setModelHidden(String(message.value), message.hidden === true);
        await this.refresh();
        return;
      case "add":
        await this.add();
        return;
      case "openConfig": {
        const config = vscode.Uri.joinPath(vscode.Uri.file(this.root()), ".crumb", "agent.json");
        try {
          await vscode.window.showTextDocument(config);
        } catch {
          void vscode.window.showInformationMessage("This project has no .crumb/agent.json yet. Run crumb here to set it up.");
        }
        return;
      }
    }
  }

  /** Types the setup command into a terminal; the user presses Enter. */
  private async add(): Promise<void> {
    const picked = await vscode.window.showQuickPick(
      Object.entries(SERVERS).map(([id, label]) => ({ id, label, description: "Runs on this machine" })),
      { placeHolder: "Connect a model server. Other APIs go in .crumb/agent.json." },
    );
    if (!picked) {
      return;
    }
    const terminal = vscode.window.createTerminal({ name: `Add ${picked.label}`, cwd: this.root() });
    terminal.show();
    const command = crumbCommand();
    terminal.sendText(`${/\s/.test(command) ? `"${command}"` : command} provider add ${picked.id}`, false);
  }
}
