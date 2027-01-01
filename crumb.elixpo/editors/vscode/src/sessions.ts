// Session history: picking an earlier Crumb session to continue, and telling
// the user when a turn ends while the chat is out of sight.

import * as vscode from "vscode";
import { AgentConnection, SessionInfo, SessionSetup } from "./acpClient";

interface SessionItem extends vscode.QuickPickItem {
  session: SessionInfo;
}

/** Asks which of the workspace's sessions to continue, newest first. */
export async function pickSession(
  agent: AgentConnection,
  cwd: string,
  current: string | undefined,
): Promise<SessionInfo | undefined> {
  const sessions = await agent.listSessions(cwd);
  if (!sessions.length) {
    void vscode.window.showInformationMessage("There are no earlier Crumb sessions in this workspace.");
    return undefined;
  }
  const items: SessionItem[] = [...sessions]
    .sort((a, b) => updatedTime(b) - updatedTime(a))
    .map((session) => ({
      label: session.title?.trim() || `Session ${session.sessionId.slice(0, 12)}`,
      description: [session.sessionId === current ? "current" : undefined, when(session)]
        .filter((part) => part)
        .join(" · "),
      detail: session.sessionId,
      session,
    }));
  const picked = await vscode.window.showQuickPick(items, {
    title: "Resume a Crumb session",
    placeHolder: "Pick a session to continue",
    matchOnDescription: true,
    matchOnDetail: true,
  });
  return picked?.session;
}

/**
 * The newest session of `sessions` other than `current`, for the welcome
 * screen's "Resume last session"; undefined when there is none.
 */
export function latestSession(
  sessions: readonly SessionInfo[],
  current: string | undefined,
): { sessionId: string; title?: string } | undefined {
  const newest = sessions
    .filter((session) => session && typeof session.sessionId === "string" && session.sessionId && session.sessionId !== current)
    .sort((a, b) => updatedTime(b) - updatedTime(a))[0];
  if (!newest) {
    return undefined;
  }
  const title = newest.title?.trim();
  return title ? { sessionId: newest.sessionId, title } : { sessionId: newest.sessionId };
}

/** An opened session: whether its conversation was replayed, and its modes and options. */
export interface OpenedSession {
  replayed: boolean;
  setup: SessionSetup;
}

/**
 * Opens a session on the agent. With `session/load` Crumb replays the saved
 * conversation as it opens (`replayed`); older Crumb versions only resume, so
 * earlier messages are not shown.
 */
export async function openSession(agent: AgentConnection, sessionId: string, cwd: string): Promise<OpenedSession> {
  if (agent.canLoadSessions) {
    return { replayed: true, setup: await agent.loadSession(sessionId, cwd) };
  }
  return { replayed: false, setup: await agent.resumeSession(sessionId, cwd) };
}

const STOPPED: Record<string, string> = {
  max_tokens: "the reply reached the length limit",
  max_turn_requests: "it reached its step limit for this turn",
  refusal: "the model declined to answer",
};

/**
 * Tells the user a turn ended when they cannot see the chat. `outcome` is the
 * stop reason, or the error that ended the turn. A turn the user stopped is
 * not announced.
 */
export function announceTurnEnd(chatVisible: boolean, outcome: string, failed = false): void {
  if (chatVisible || (!failed && outcome === "cancelled")) {
    return;
  }
  const finished = !failed && outcome === "end_turn";
  const text = finished ? "Crumb finished." : `Crumb stopped: ${failed ? outcome : (STOPPED[outcome] ?? outcome)}`;
  const show = finished
    ? vscode.window.showInformationMessage(text, "Show")
    : vscode.window.showWarningMessage(text, "Show");
  void show.then((choice) => {
    if (choice === "Show") {
      void vscode.commands.executeCommand("crumb.chat.focus");
    }
  });
}

function updatedTime(session: SessionInfo): number {
  const time = session.updatedAt ? Date.parse(session.updatedAt) : NaN;
  return Number.isNaN(time) ? 0 : time;
}

function when(session: SessionInfo): string | undefined {
  const time = updatedTime(session);
  return time ? new Date(time).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : undefined;
}
