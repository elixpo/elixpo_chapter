// The workspace folder Crumb works in. In a multi-root workspace the user
// picks it, and the choice is kept for that workspace.

import * as os from "os";
import * as vscode from "vscode";

const KEY = "crumb.folder";

export class FolderChoice {
  constructor(private readonly state: vscode.Memento) {}

  /** The remembered folder, else the active editor's, else the first; never asks. */
  current(): string {
    const folders = fileFolders();
    const chosen = this.remembered(folders) ?? activeFolder(folders) ?? folders[0];
    return chosen?.uri.fsPath ?? os.homedir();
  }

  /** Asks once in a multi-root workspace. Dismissing uses `current()` without remembering it. */
  async choose(): Promise<string> {
    const folders = fileFolders();
    if (folders.length > 1 && !this.remembered(folders)) {
      return (await this.pick()) ?? this.current();
    }
    return this.current();
  }

  /** Shows the folders, the current one first, and remembers the pick. */
  async pick(): Promise<string | undefined> {
    const current = this.current();
    const items = fileFolders()
      .map((folder) => ({ label: folder.name, description: folder.uri.fsPath }))
      .sort((a, b) => Number(b.description === current) - Number(a.description === current));
    const picked = await vscode.window.showQuickPick(items, {
      title: "Crumb workspace folder",
      placeHolder: "Pick the folder Crumb works in",
      matchOnDescription: true,
    });
    if (picked) {
      await this.state.update(KEY, picked.description);
    }
    return picked?.description;
  }

  private remembered(folders: readonly vscode.WorkspaceFolder[]): vscode.WorkspaceFolder | undefined {
    const saved = this.state.get<string>(KEY);
    return folders.find((folder) => folder.uri.fsPath === saved);
  }
}

/** The open workspace folders on disk. */
export function fileFolders(): vscode.WorkspaceFolder[] {
  return (vscode.workspace.workspaceFolders ?? []).filter((folder) => folder.uri.scheme === "file");
}

/** The folder on disk that holds `uri`, if one does. */
export function folderOf(uri: vscode.Uri): string | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  return folder?.uri.scheme === "file" ? folder.uri.fsPath : undefined;
}

function activeFolder(folders: readonly vscode.WorkspaceFolder[]): vscode.WorkspaceFolder | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  const path = uri ? folderOf(uri) : undefined;
  return folders.find((folder) => folder.uri.fsPath === path);
}
