// Links that open a Crumb session in VS Code:
//   vscode://elixpo.crumb-agent/session?id=<session id>&cwd=<folder>
// `crumb session open --vscode <id>` and `/session vscode` in the terminal
// build them. Everything in a link is untrusted: the id must look like a
// Crumb session id, the folder must hold that session, and a folder that is
// not open is only opened after the user agrees.

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { fileFolders } from "./folder";

/** The same rule as Crumb's `SessionId`: 1-64 ASCII letters, digits, `-` or `_`. */
export const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** A link waiting for the window that opens its folder, kept in global state. */
const PENDING_KEY = "crumb.pendingSessionLink";
/** How long a new window may take to pick up a pending link. */
const PENDING_MS = 2 * 60 * 1000;

export interface SessionLink {
  id: string;
  /** An absolute folder, or undefined when the link names none. */
  cwd?: string;
}

interface PendingLink extends SessionLink {
  at: number;
}

/** What the handler needs from the chat view. */
export interface SessionOpener {
  openSessionById(sessionId: string, cwd: string): Promise<void>;
}

/**
 * Reads a session link, or returns why it is refused. VS Code decodes the
 * query once before the handler sees it, so the folder may contain `&` or
 * `=`; Crumb writes `cwd` last, and everything after `cwd=` is the folder.
 */
export function parseSessionLink(uri: vscode.Uri): SessionLink | string {
  if (uri.path !== "/session") {
    return `Crumb does not handle the link path ${JSON.stringify(uri.path.slice(0, 80))}.`;
  }
  let query = uri.query;
  if (!query.includes("=") && /%3D/i.test(query)) {
    query = safeDecode(query) ?? query;
  }
  const cwdAt = query.search(/(?:^|&)cwd=/);
  const head = cwdAt >= 0 ? query.slice(0, cwdAt) : query;
  let cwd = cwdAt >= 0 ? query.slice(cwdAt).replace(/^&?cwd=/, "") : undefined;
  const values = new Map<string, string>();
  for (const part of head.split("&")) {
    const equals = part.indexOf("=");
    if (equals > 0) {
      values.set(part.slice(0, equals), part.slice(equals + 1));
    }
  }
  const id = values.get("id") ?? "";
  if (!SESSION_ID.test(id)) {
    return "The link does not name a valid Crumb session id.";
  }
  if (cwd !== undefined) {
    // A link that reached VS Code without being decoded still starts with an
    // encoded separator, which no real folder name does.
    if (/^(%2F|%5C|[A-Za-z]%3A)/i.test(cwd)) {
      cwd = safeDecode(cwd) ?? cwd;
    }
    if (!cwd || cwd.includes("\0") || !path.isAbsolute(cwd)) {
      return "The link's folder is not an absolute path.";
    }
    cwd = path.normalize(cwd);
  }
  return { id, cwd };
}

/** Whether two folders are the same, following symlinks when they exist. */
export function sameFolder(left: string, right: string): boolean {
  const canonical = (folder: string): string => {
    let resolved = path.resolve(folder);
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {
      // A folder that does not exist compares by its path.
    }
    resolved = resolved.replace(/[\\/]+$/, "") || resolved;
    return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
  };
  return canonical(left) === canonical(right);
}

/** The open workspace folder a link's folder names. */
export function openFolderFor(cwd: string): vscode.WorkspaceFolder | undefined {
  return vscode.workspace.workspaceFolders?.find(
    (folder) => folder.uri.scheme === "file" && sameFolder(folder.uri.fsPath, cwd),
  );
}

/** Whether `cwd` holds a saved Crumb session with this id. */
function hasSession(cwd: string, id: string): boolean {
  try {
    return fs.statSync(path.join(cwd, ".crumb", "sessions", "crumb", id)).isDirectory();
  } catch {
    return false;
  }
}

export class SessionUriHandler implements vscode.UriHandler {
  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly opener: SessionOpener,
    private readonly log: vscode.OutputChannel,
  ) {}

  async handleUri(uri: vscode.Uri): Promise<void> {
    const link = parseSessionLink(uri);
    if (typeof link === "string") {
      this.log.appendLine(`Refused a link: ${link}`);
      void vscode.window.showErrorMessage(link);
      return;
    }
    // A link without a folder means whichever open folder holds the session.
    const folders = fileFolders();
    const holder = folders.find((folder) => hasSession(folder.uri.fsPath, link.id)) ?? folders[0];
    const cwd = link.cwd ?? holder?.uri.fsPath;
    if (!cwd) {
      void vscode.window.showErrorMessage("Open the session's folder first, then follow the link again.");
      return;
    }
    if (!hasSession(cwd, link.id)) {
      void vscode.window.showErrorMessage(`There is no Crumb session ${link.id} in ${cwd}.`);
      return;
    }
    const open = openFolderFor(cwd);
    if (open) {
      await this.opener.openSessionById(link.id, open.uri.fsPath);
      return;
    }
    await this.offerFolder({ id: link.id, cwd });
  }

  /** Asks before opening a folder that is not open in this window. */
  private async offerFolder(link: Required<SessionLink>): Promise<void> {
    const here = "Open Folder";
    const elsewhere = "Open in New Window";
    const choice = await vscode.window.showWarningMessage(
      `Crumb session ${link.id} belongs to a folder that is not open in this window.`,
      { modal: true, detail: link.cwd },
      here,
      elsewhere,
    );
    if (choice !== here && choice !== elsewhere) {
      return;
    }
    const pending: PendingLink = { ...link, at: Date.now() };
    await this.context.globalState.update(PENDING_KEY, pending);
    await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(link.cwd), {
      forceNewWindow: choice === elsewhere,
    });
  }
}

/**
 * Continues a link whose folder this window has just opened. Called on
 * activation; a link is used once and expires after two minutes.
 */
export async function resumePendingLink(
  context: vscode.ExtensionContext,
  opener: SessionOpener,
): Promise<void> {
  const pending = context.globalState.get<PendingLink>(PENDING_KEY);
  if (!pending) {
    return;
  }
  const fresh = typeof pending.at === "number" && Date.now() - pending.at < PENDING_MS;
  if (!fresh) {
    await context.globalState.update(PENDING_KEY, undefined);
    return;
  }
  if (typeof pending.cwd !== "string" || typeof pending.id !== "string" || !SESSION_ID.test(pending.id)) {
    await context.globalState.update(PENDING_KEY, undefined);
    return;
  }
  const open = openFolderFor(pending.cwd);
  if (!open) {
    // Another window may still be opening the folder.
    return;
  }
  await context.globalState.update(PENDING_KEY, undefined);
  await opener.openSessionById(pending.id, open.uri.fsPath);
}

function safeDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}
