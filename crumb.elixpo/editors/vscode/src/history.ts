// Session history for every workspace folder: list, rename and archive.

import * as vscode from "vscode";
import { AgentConnection } from "./acpClient";

const SESSIONS = "com.elixpo.crumb/sessions";

export interface HistorySession {
  id: string;
  title: string;
  updatedAt?: string;
  archived: boolean;
  current: boolean;
  /** Pinned by the user in this editor; listed first. */
  pinned?: boolean;
}

export interface HistoryFolder {
  name: string;
  path: string;
  sessions: HistorySession[];
  error?: string;
}

export function canEditHistory(meta: Record<string, unknown>): boolean {
  return meta[SESSIONS] === true;
}

export function workspacePaths(): { name: string; path: string }[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === "file")
    .map((folder) => ({ name: folder.name, path: folder.uri.fsPath }));
}

interface Listed {
  sessionId: string;
  title?: string | null;
  updatedAt?: string | null;
  archived?: boolean;
}

export async function loadHistory(
  agent: AgentConnection,
  meta: Record<string, unknown>,
  current: string | undefined,
): Promise<HistoryFolder[]> {
  return Promise.all(
    workspacePaths().map(async ({ name, path }) => {
      try {
        const listed: Listed[] = canEditHistory(meta)
          ? ((await agent.extension("_crumb/session/list", { cwd: path })) as { sessions?: Listed[] }).sessions ?? []
          : await agent.listSessions(path);
        const sessions = listed
          .map((session) => ({
            id: session.sessionId,
            title: session.title?.trim() || `Session ${session.sessionId.slice(0, 12)}`,
            updatedAt: session.updatedAt ?? undefined,
            archived: session.archived === true,
            current: session.sessionId === current,
          }))
          .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
        return { name, path, sessions };
      } catch (error) {
        return { name, path, sessions: [], error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
}
