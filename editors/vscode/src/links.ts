// Opens the `path:line:col` references the webview turns into links.
// The webview is not trusted: every path is checked here before it opens.

import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

export interface LinkTarget {
  path: string;
  line?: number;
  col?: number;
  endLine?: number;
}

const MAX_PATH = 1_024;
const MAX_NUMBER = 10_000_000;

/** The target in a message from the webview, if it is well formed. */
export function linkTarget(message: { path?: unknown; line?: unknown; col?: unknown; endLine?: unknown }): LinkTarget | undefined {
  if (typeof message.path !== "string" || !message.path || message.path.length > MAX_PATH || message.path.includes("\0")) {
    return undefined;
  }
  return {
    path: message.path,
    line: positive(message.line),
    col: positive(message.col),
    endLine: positive(message.endLine),
  };
}

function positive(value: unknown): number | undefined {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number > 0 && number <= MAX_NUMBER ? number : undefined;
}

/**
 * Opens `target` at its line and column. A relative path must resolve inside
 * the session's folder or a workspace folder; an absolute path is opened if
 * it is a file. Anything else is ignored.
 */
export async function openLink(target: LinkTarget, cwd: string): Promise<boolean> {
  const uri = await resolveFile(target.path, cwd);
  if (!uri) {
    return false;
  }
  try {
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true, selection: selectionFor(document, target) });
  } catch {
    // Not a text file: let VS Code pick an editor for it.
    await vscode.commands.executeCommand("vscode.open", uri);
  }
  return true;
}

async function resolveFile(raw: string, cwd: string): Promise<vscode.Uri | undefined> {
  const expanded = raw.replace(/^~(?=[\\/])/, os.homedir());
  const candidates: string[] = [];
  if (path.isAbsolute(expanded)) {
    candidates.push(path.normalize(expanded));
  } else {
    const roots = [cwd, ...(vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === "file").map((f) => f.uri.fsPath)];
    for (const root of new Set(roots)) {
      const full = path.resolve(root, expanded);
      if (isInside(root, full)) {
        candidates.push(full);
      }
    }
  }
  for (const candidate of candidates) {
    const uri = vscode.Uri.file(candidate);
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type & vscode.FileType.File) {
        return uri;
      }
    } catch {
      // Try the next folder.
    }
  }
  return undefined;
}

function isInside(root: string, full: string): boolean {
  const relative = path.relative(root, full);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function selectionFor(document: vscode.TextDocument, target: LinkTarget): vscode.Selection | undefined {
  if (!target.line) {
    return undefined;
  }
  const last = document.lineCount - 1;
  const line = Math.min(target.line - 1, last);
  const column = Math.min((target.col ?? 1) - 1, document.lineAt(line).text.length);
  if (target.endLine && target.endLine > target.line) {
    const end = Math.min(target.endLine - 1, last);
    return new vscode.Selection(line, 0, end, document.lineAt(end).text.length);
  }
  return new vscode.Selection(line, column, line, column);
}
