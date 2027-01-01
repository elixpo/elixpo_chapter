// The composer's "+" menu: what else can go with the next prompt.

import * as path from "path";
import * as vscode from "vscode";
import type { AgentConnection } from "./acpClient";
import { clipboardImage, screenshot } from "./capture";
import { ContextItem, fileItem, isSecretFile, pickContext, selectionItem } from "./context";

export type NewItem = Omit<ContextItem, "id">;

interface Entry extends vscode.QuickPickItem {
  run?: () => Promise<NewItem[] | string | void>;
}

const MAX_TEXT = 100_000;
const MAX_RECENT = 15;

/** Shows the menu; returns the items to attach, or a message saying why not. */
export async function attachMenu(
  cwd: string,
  resume: () => void,
  mcp?: () => Promise<NewItem[] | string>,
): Promise<NewItem[] | string> {
  const entry = (icon: string, label: string, run: Entry["run"]): Entry => ({ label: `$(${icon}) ${label}`, run });
  const entries: Entry[] = [
    entry("files", "Open Editors", openEditors),
    entry("folder", "Files & Folders...", filesAndFolders),
    entry("file-media", "Image...", image),
    entry("device-camera", "Screenshot Window or Region", screenshot),
    ...(process.platform === "linux" ? [entry("clippy", "Image from Clipboard", clipboardImage)] : []),
    ...(mcp ? [entry("plug", "MCP Resources...", mcp)] : []),
    entry("list-selection", "Selection or Workspace File...", one),
    entry("bookmark", "Instructions...", () => fromFolder(cwd, "Instructions", ["AGENTS.md", "CLAUDE.md"])),
    entry("lightbulb", "Skills...", () => named(cwd, ".crumb/skills", "Skill")),
    entry("extensions", "Plugins...", () => named(cwd, ".crumb/packages", "Plugin")),
    entry("git-pull-request", "Source Control...", sourceControl),
    entry("error", "Problems...", problems),
    entry("symbol-class", "Symbols...", symbols),
    entry("history", "Sessions...", async () => resume()),
  ];
  const recent = recentFiles();
  if (recent.length) {
    entries.push({ label: "recently opened", kind: vscode.QuickPickItemKind.Separator });
    for (const uri of recent) {
      entries.push({
        label: `$(file) ${path.posix.basename(uri.path)}`,
        description: vscode.workspace.asRelativePath(uri),
        run: async () => toItems([uri]),
      });
    }
  }
  const picked = await vscode.window.showQuickPick(entries, {
    placeHolder: "Search attachments",
    matchOnDescription: true,
  });
  return (await picked?.run?.()) || [];
}

/** Picks one resource of the workspace's MCP servers and reads its text. */
export async function mcpResources(agent: AgentConnection, sessionId: string): Promise<NewItem[] | string> {
  const listed = (await agent.extension("_crumb/mcp/resources", { sessionId })) as {
    resources?: { server: string; uri: string; name: string; description?: string | null }[];
    problems?: { server: string; message: string }[];
  };
  const resources = listed.resources ?? [];
  if (!resources.length) {
    const problem = listed.problems?.[0];
    return problem
      ? `${problem.server}: ${problem.message}`
      : "No MCP resources. Add a local server to .crumb/agent.json.";
  }
  const picked = await vscode.window.showQuickPick(
    resources.map((resource) => ({
      label: resource.name,
      description: resource.server,
      detail: resource.description ?? resource.uri,
      resource,
    })),
    { placeHolder: "Attach an MCP resource", matchOnDescription: true, matchOnDetail: true },
  );
  if (!picked) {
    return [];
  }
  const { server, uri, name } = picked.resource;
  const read = (await agent.extension("_crumb/mcp/read", { sessionId, server, uri })) as { text?: string };
  return [textItem(name, uri, `MCP resource ${uri} from ${server}:\n${read.text ?? ""}`)];
}

/** Files open in editor tabs, in tab order, secret files left out. */
export function recentFiles(): vscode.Uri[] {
  const seen = new Map<string, vscode.Uri>();
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && tab.input.uri.scheme === "file" && !isSecretFile(tab.input.uri)) {
        seen.set(tab.input.uri.toString(), tab.input.uri);
      }
    }
  }
  return [...seen.values()].slice(0, MAX_RECENT);
}

async function toItems(uris: readonly vscode.Uri[]): Promise<NewItem[] | string> {
  const items: NewItem[] = [];
  let problem: string | undefined;
  for (const uri of uris) {
    const item = await fileItem(uri);
    if (typeof item === "string") {
      problem = item;
    } else {
      items.push(item);
    }
  }
  return items.length || !problem ? items : problem;
}

function textItem(label: string, detail: string, text: string): NewItem {
  return {
    kind: "text",
    uri: vscode.Uri.from({ scheme: "crumb-context", path: `/${label}` }),
    label,
    detail,
    text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… (cut)` : text,
  };
}

async function openEditors(): Promise<NewItem[] | string> {
  return toItems(recentFiles());
}

async function filesAndFolders(): Promise<NewItem[] | string> {
  const picked = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: true,
    canSelectMany: true,
    openLabel: "Attach",
  });
  const items: NewItem[] = [];
  const files: vscode.Uri[] = [];
  for (const uri of picked ?? []) {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.type & vscode.FileType.Directory) {
      const names = (await vscode.workspace.fs.readDirectory(uri)).map(([name, type]) =>
        type & vscode.FileType.Directory ? `${name}/` : name,
      );
      const label = `${path.posix.basename(uri.path)}/`;
      items.push(textItem(label, uri.fsPath, `Folder ${uri.fsPath}:\n${names.join("\n")}`));
    } else {
      files.push(uri);
    }
  }
  const added = await toItems(files);
  return typeof added === "string" ? added : [...items, ...added];
}

async function image(): Promise<NewItem[] | string> {
  const picked = await vscode.window.showOpenDialog({
    canSelectMany: true,
    openLabel: "Attach",
    filters: { Images: ["png", "jpg", "jpeg", "gif", "webp"] },
  });
  const items: NewItem[] = [];
  for (const uri of picked ?? []) {
    const bytes = await vscode.workspace.fs.readFile(uri);
    const extension = path.posix.extname(uri.path).slice(1).toLowerCase();
    items.push({
      kind: "image",
      uri,
      label: path.posix.basename(uri.path),
      detail: uri.fsPath,
      text: Buffer.from(bytes).toString("base64"),
      mimeType: `image/${extension === "jpg" ? "jpeg" : extension}`,
    });
  }
  return items;
}

async function one(): Promise<NewItem[] | string> {
  const item = await pickContext();
  return typeof item === "string" ? item : item ? [item] : [];
}

async function fromFolder(cwd: string, what: string, names: string[]): Promise<NewItem[] | string> {
  const found: vscode.Uri[] = [];
  for (const name of names) {
    const uri = vscode.Uri.joinPath(vscode.Uri.file(cwd), name);
    try {
      await vscode.workspace.fs.stat(uri);
      found.push(uri);
    } catch {
      // Not in this project.
    }
  }
  return found.length ? toItems(found) : `${what}: none found in this project.`;
}

/** Skills and plugins are named for the agent, which loads them itself. */
async function named(cwd: string, folder: string, what: string): Promise<NewItem[] | string> {
  let names: string[] = [];
  try {
    names = (await vscode.workspace.fs.readDirectory(vscode.Uri.joinPath(vscode.Uri.file(cwd), folder))).map(
      ([name]) => name,
    );
  } catch {
    // The folder does not exist.
  }
  if (!names.length) {
    return `No ${what.toLowerCase()}s in ${folder}.`;
  }
  const picked = await vscode.window.showQuickPick(names, { placeHolder: `${what} to use` });
  return picked
    ? [textItem(`${what}: ${picked}`, `${folder}/${picked}`, `Use the ${what.toLowerCase()} "${picked}" from ${folder}.`)]
    : [];
}

interface GitRepository {
  diff(cached?: boolean): Promise<string>;
}

async function sourceControl(): Promise<NewItem[] | string> {
  const extension = vscode.extensions.getExtension("vscode.git");
  const git = extension && (await extension.activate());
  const repository: GitRepository | undefined = git?.getAPI(1).repositories[0];
  if (!repository) {
    return "No git repository is open.";
  }
  const diff = `${await repository.diff(true)}\n${await repository.diff()}`;
  // Leave out the hunks of secret files.
  const safe = diff
    .split(/^(?=diff --git )/m)
    .filter((part) => {
      const name = /^diff --git a\/.* b\/(.*)$/m.exec(part)?.[1];
      return !name || !isSecretFile(vscode.Uri.file(`/${name}`));
    })
    .join("")
    .trim();
  return safe ? [textItem("git changes", "Staged and unstaged changes", safe)] : "There are no changes.";
}

async function problems(): Promise<NewItem[] | string> {
  const lines = vscode.languages.getDiagnostics().flatMap(([uri, found]) =>
    isSecretFile(uri)
      ? []
      : found
          .filter((diagnostic) => diagnostic.severity <= vscode.DiagnosticSeverity.Warning)
          .map(
            (diagnostic) =>
              `${vscode.workspace.asRelativePath(uri)}:${diagnostic.range.start.line + 1}: ${diagnostic.message}`,
          ),
  );
  return lines.length
    ? [textItem(`problems (${lines.length})`, "Errors and warnings", lines.join("\n"))]
    : "There are no errors or warnings.";
}

async function symbols(): Promise<NewItem[] | string> {
  const query = await vscode.window.showInputBox({ prompt: "Symbol name" });
  if (!query) {
    return [];
  }
  const found =
    (await vscode.commands.executeCommand<vscode.SymbolInformation[]>("vscode.executeWorkspaceSymbolProvider", query)) ??
    [];
  const picked = await vscode.window.showQuickPick(
    found.slice(0, 200).map((symbol) => ({
      label: symbol.name,
      description: vscode.workspace.asRelativePath(symbol.location.uri),
      symbol,
    })),
    { placeHolder: found.length ? "Symbol to attach" : "No symbols found" },
  );
  if (!picked) {
    return [];
  }
  const { uri, range } = picked.symbol.location;
  const editor = await vscode.window.showTextDocument(uri, { preview: true });
  editor.selection = new vscode.Selection(range.start, range.end);
  const item = selectionItem(editor);
  return typeof item === "string" ? item : [item];
}
