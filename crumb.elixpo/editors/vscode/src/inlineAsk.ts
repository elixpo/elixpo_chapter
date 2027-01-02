// "Crumb: Ask about Selection": a request about the selected lines, run in
// a session of its own on the chat's `crumb acp`. A proposed edit opens in
// the diff editor through the approval flow (approvals.ts), whose Accept and
// Reject answer Crumb's permission request. Crumb applies an accepted edit
// itself; this file never writes to the workspace.

import * as path from "path";
import * as vscode from "vscode";
import { PermissionAnswer, PermissionRequest, SessionUpdate, TextContent } from "./acpClient";
import { ChatViewProvider, SideSession, describe, withHint } from "./chatView";
import { diffBlocks } from "./diffReview";
import {
  InlineRequest,
  MAX_SELECTION_BYTES,
  editedPaths,
  filesOutside,
  inlinePrompt,
  isSecretPath,
  lineLabel,
  notificationText,
  selectedLines,
  untouchedNote,
} from "./inlinePrompt";

/** One ask, from the input box to the end of Crumb's turn. */
interface Run {
  group: string;
  label: string;
  question: string;
  /** The selected file on disk, the only file the ask may edit. */
  filePath: string;
  displayPath: string;
  /** The workspace folder of the file, for relative paths in edits. */
  base?: string;
  /** Other files Crumb tried to edit; their edits were rejected. */
  untouched: string[];
  session?: SessionSide;
  cancelled: boolean;
  /** Text Crumb wrote back. */
  answer: string;
  /** Whether Crumb proposed an edit with a diff, and whether one was accepted. */
  proposed: boolean;
  accepted: boolean;
  /** Shows `message` in a progress notification, which replaces the input box. */
  status(message: string): void;
}

type SessionSide = Pick<SideSession, "sessionId" | "connection">;

export class InlineAsk implements vscode.Disposable {
  private running?: Run;
  private next = 1;

  constructor(private readonly chat: ChatViewProvider) {}

  async start(): Promise<void> {
    if (this.running) {
      const picked = await vscode.window.showInformationMessage(
        "Crumb is already working on an inline ask.",
        "Cancel It",
      );
      if (picked) {
        this.cancel();
      }
      return;
    }
    const request = selectionRequest(vscode.window.activeTextEditor);
    if (typeof request === "string") {
      void vscode.window.showWarningMessage(request);
      return;
    }
    this.input(request);
  }

  /** Stops the running ask: expires its approvals and sends `session/cancel`. */
  cancel(): void {
    const run = this.running;
    if (!run || run.cancelled) {
      return;
    }
    run.cancelled = true;
    this.chat.approvals.cancelAll(run.group);
    if (run.session && !run.session.connection.isClosed) {
      run.session.connection.cancel(run.session.sessionId);
    }
  }

  dispose(): void {
    this.cancel();
  }

  /**
   * Shows the input box. Enter starts the run and keeps the box open, busy,
   * until Crumb asks for approval or the turn ends; Esc then cancels.
   */
  private input(request: InlineRequest): void {
    const label = `${path.posix.basename(vscode.Uri.parse(request.uri).path)}:${lineLabel(request.span)}`;
    const box = vscode.window.createInputBox();
    box.title = `Ask Crumb about ${label}`;
    box.placeholder = "Describe the change, or ask a question";
    box.prompt = "Enter sends. Crumb shows any edit as a diff to accept or reject.";
    let sent = false;
    let handedOff = false;
    box.onDidAccept(() => {
      const question = box.value.trim();
      if (sent || !question) {
        return;
      }
      sent = true;
      box.busy = true;
      box.enabled = false;
      box.ignoreFocusOut = true;
      box.prompt = "Crumb is working… Esc cancels.";
      void this.run({ ...request, question }, label, () => {
        if (!handedOff) {
          handedOff = true;
          box.hide();
        }
      }).finally(() => {
        handedOff = true;
        box.dispose();
      });
    });
    box.onDidHide(() => {
      if (!sent) {
        box.dispose();
      } else if (!handedOff) {
        // Esc while Crumb works.
        handedOff = true;
        this.cancel();
        box.dispose();
      }
    });
    box.show();
  }

  private async run(request: InlineRequest, label: string, hideInput: () => void): Promise<void> {
    let progress: vscode.Progress<{ message?: string }> | undefined;
    let progressShown = false;
    let status = "";
    let finish = (): void => undefined;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const run: Run = {
      group: `inline-${this.next++}`,
      label,
      question: request.question,
      filePath: vscode.Uri.parse(request.uri).fsPath,
      displayPath: request.displayPath,
      base: vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(request.uri))?.uri.fsPath,
      untouched: [],
      cancelled: false,
      answer: "",
      proposed: false,
      accepted: false,
      status: (message) => {
        hideInput();
        status = message;
        if (progress) {
          progress.report({ message });
        } else if (!progressShown) {
          progressShown = true;
          void vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `Crumb · ${label}`, cancellable: true },
            (shown, token) => {
              progress = shown;
              shown.report({ message: status });
              token.onCancellationRequested(() => this.cancel());
              return finished;
            },
          );
        }
      },
    };
    this.running = run;
    let session: SideSession | undefined;
    try {
      session = await this.chat.beginSideSession(
        {
          update: (update) => collect(run, update),
          requestPermission: (permission) => this.permission(run, permission),
        },
        vscode.Uri.parse(request.uri),
      );
      run.session = session;
      if (run.cancelled) {
        return;
      }
      const stopReason = await session.connection.prompt(session.sessionId, inlinePrompt(request));
      if (!run.cancelled && stopReason !== "cancelled") {
        this.report(run);
      }
    } catch (error) {
      if (!run.cancelled) {
        void vscode.window.showErrorMessage(withHint(describe(error)), "Show Log").then((picked) => {
          if (picked) {
            void vscode.commands.executeCommand("crumb.showLog");
          }
        });
      }
    } finally {
      this.chat.approvals.cancelAll(run.group);
      session?.end();
      finish();
      if (this.running === run) {
        this.running = undefined;
      }
    }
  }

  /** A permission request of the ask's session: edits open as diffs, other requests go to the chat. */
  private async permission(run: Run, request: PermissionRequest): Promise<PermissionAnswer> {
    if (run.cancelled) {
      return undefined;
    }
    const outside = filesOutside(run.filePath, editedPaths(request.toolCall), run.base);
    if (outside.length) {
      return rejectOutside(run, request, outside);
    }
    const hasDiff = diffBlocks(request.toolCall.content).length > 0;
    run.proposed ||= hasDiff;
    run.status(
      hasDiff
        ? "Review the edit. Accept and Reject are in the diff editor's title bar; closing it cancels."
        : "Crumb is asking for approval in the chat.",
    );
    const answer = await this.chat.approvals.ask(request, {
      group: run.group,
      review: true,
      onReviewClosed: () => this.cancel(),
    });
    const kind = request.options.find((option) => option.optionId === answer)?.kind;
    if (hasDiff && kind?.startsWith("allow")) {
      run.accepted = true;
    }
    if (answer !== undefined && !run.cancelled) {
      run.status("Crumb is finishing…");
    }
    return answer;
  }

  /** What the user sees when the turn ends. */
  private report(run: Run): void {
    const answer = run.answer.trim();
    const note = untouchedNote(run.untouched, run.displayPath);
    const heading = `Inline ask about ${run.label}: ${run.question}`;
    let message: string;
    if (run.accepted) {
      message = answer ? `Crumb edited ${run.label}. ${notificationText(answer)}` : `Crumb edited ${run.label}.`;
    } else if (answer) {
      message = notificationText(answer);
    } else if (run.proposed) {
      message = `Crumb did not change ${run.label}.`;
    } else {
      message = note ? "" : "Crumb finished without an answer.";
    }
    message = [message, note].filter(Boolean).join(" ");
    const actions = answer ? ["Show in Chat"] : [];
    void vscode.window.showInformationMessage(message, ...actions).then((picked) => {
      if (picked) {
        this.chat.showSideAnswer(heading, answer);
      }
    });
  }
}

/**
 * Denies an edit that touches files other than the selected one, without
 * showing it, and remembers those files for the report. The whole request
 * is denied, since one call cannot be approved in part.
 */
function rejectOutside(run: Run, request: PermissionRequest, outside: string[]): PermissionAnswer {
  for (const file of outside) {
    const shown = vscode.workspace.asRelativePath(file);
    if (!run.untouched.includes(shown)) {
      run.untouched.push(shown);
    }
  }
  const reject =
    request.options.find((option) => option.kind === "reject_once") ??
    request.options.find((option) => option.kind.startsWith("reject"));
  // With no deny option offered, cancelling is the only safe answer.
  return reject?.optionId;
}

/** Keeps the text Crumb writes back. */
function collect(run: Run, update: SessionUpdate): void {
  if (update.sessionUpdate === "agent_message_chunk") {
    const corrected = update._meta?.crumb?.corrected;
    const text = typeof corrected === "string" ? corrected : (update.content as TextContent | undefined)?.text;
    if (update._meta?.crumb?.revised) {
      run.answer = "";
    } else if (text) {
      run.answer += text;
    }
  }
}

/** The selection of `editor` as a request with no question yet, or why it cannot be sent. */
function selectionRequest(editor: vscode.TextEditor | undefined): InlineRequest | string {
  if (!editor || editor.selection.isEmpty) {
    return "Select some code in an editor first.";
  }
  const document = editor.document;
  if (document.uri.scheme !== "file") {
    return "Crumb can only edit files on disk. Save the file first.";
  }
  if (isSecretPath(document.uri.path)) {
    return "Crumb does not send secret files such as .env files, keys or SSH identities.";
  }
  const text = document.getText(editor.selection);
  if (Buffer.byteLength(text, "utf8") > MAX_SELECTION_BYTES) {
    return "The selection is too large (over 200 KB). Select less.";
  }
  return {
    question: "",
    uri: document.uri.toString(),
    displayPath: vscode.workspace.asRelativePath(document.uri),
    span: selectedLines(editor.selection.start, editor.selection.end),
    text,
  };
}
