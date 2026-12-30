// Approval cards: Crumb's `session/request_permission` requests answered
// from the chat, or from the diff editor of a proposed edit.

import * as vscode from "vscode";
import { PermissionAnswer, PermissionRequest, SessionUpdate } from "./acpClient";
import { DiffReview, FileDiff, diffBlocks } from "./diffReview";

/** Messages about approvals that the extension posts to the webview. */
export type ApprovalToWebview =
  | {
      type: "approval";
      id: string;
      title: string;
      kind?: string;
      command?: string;
      input?: string;
      /** Files the call changes; `diff` indexes the reviewable ones. */
      files: { path: string; diff?: number }[];
      options: { optionId: string; kind: string; label: string }[];
    }
  | { type: "approvalResolved"; id: string; outcome: string }
  | { type: "toolDiffs"; id: string; files: string[] };

/** Messages about approvals that the webview posts to the extension. */
export type ApprovalFromWebview =
  | { type: "approve"; id: string; optionId: string }
  | { type: "reviewDiff"; id: string; index: number }
  | { type: "viewDiff"; toolId: string; index: number };

export interface ApprovalHost {
  post(message: ApprovalToWebview): void;
  /** Whether the chat is on screen. */
  visible(): boolean;
  show(): void;
}

/** Button labels, as the terminal's approval prompt words them. */
const CHOICE_LABEL: Record<string, string> = {
  allow_once: "Allow once",
  allow_always: "Always allow",
  reject_once: "Deny",
};

/** The most raw tool input shown on a card. */
const MAX_INPUT = 2_000;
/** Finished tool calls whose diffs are kept for "View diff". */
const MAX_TOOL_DIFFS = 50;

/** The group of the chat's own approvals. */
export const CHAT_GROUP = "chat";

export interface AskOptions {
  /** Approvals are expired by group; the chat's are `CHAT_GROUP`. */
  group?: string;
  /**
   * Open the diffs of an edit for review straight away, with no card in the
   * chat. Requests without a diff still get a card.
   */
  review?: boolean;
  /** Called when the user closes the last review editor of the request. */
  onReviewClosed?: () => void;
}

interface Pending {
  group: string;
  title: string;
  options: { optionId: string; kind: string }[];
  diffs: FileDiff[];
  onReviewClosed?: () => void;
  resolve(answer: PermissionAnswer): void;
}

export class Approvals implements vscode.Disposable {
  private readonly diffs = new DiffReview();
  private readonly pending = new Map<string, Pending>();
  private readonly toolDiffs = new Map<string, FileDiff[]>();
  private readonly registrations: vscode.Disposable[];
  private next = 1;

  constructor(private readonly host: ApprovalHost) {
    this.registrations = [
      vscode.commands.registerCommand("crumb.acceptEdit", (uri?: unknown) => this.fromEditor(uri, "allow_once")),
      vscode.commands.registerCommand("crumb.rejectEdit", (uri?: unknown) => this.fromEditor(uri, "reject_once")),
      this.diffs.onDidCloseReview((id) => this.pending.get(id)?.onReviewClosed?.()),
    ];
  }

  /**
   * Shows a card, or with `review` the edit's diffs, and waits for the
   * answer; `undefined` when cancelled.
   */
  ask(request: PermissionRequest, ask: AskOptions = {}): Promise<PermissionAnswer> {
    const id = `approval-${this.next++}`;
    const call = request.toolCall;
    const title = call.title || "a tool";
    const diffs = diffBlocks(call.content);
    const files: { path: string; diff?: number }[] = diffs.map((diff, index) => ({
      path: vscode.workspace.asRelativePath(diff.path),
      diff: index,
    }));
    for (const location of call.locations ?? []) {
      if (!diffs.some((diff) => diff.path === location.path)) {
        files.push({ path: vscode.workspace.asRelativePath(location.path) });
      }
    }
    const named = (call.rawInput as { path?: unknown } | undefined)?.path;
    if (!files.length && isEditTool(title) && typeof named === "string") {
      files.push({ path: named });
    }
    const options = request.options.map((option) => ({
      optionId: option.optionId,
      kind: option.kind,
      label: CHOICE_LABEL[option.kind] ?? option.name,
    }));
    const group = ask.group ?? CHAT_GROUP;
    return new Promise((resolve) => {
      this.pending.set(id, { group, title, options, diffs, onReviewClosed: ask.onReviewClosed, resolve });
      if (ask.review && diffs.length) {
        // Accept and Reject in the diff editors' title answer it.
        for (const diff of diffs) {
          void this.diffs.review(id, diff, { preview: false });
        }
        return;
      }
      this.host.post({
        type: "approval",
        id,
        title,
        kind: call.kind,
        ...describeInput(call),
        files,
        options,
      });
      if (!this.host.visible()) {
        void vscode.window.showInformationMessage(`Crumb is asking to run ${title}.`, "Show").then((picked) => {
          if (picked) {
            this.host.show();
          }
        });
      }
    });
  }

  /** Handles a message from the webview; ids and indexes are checked here. */
  receive(message: ApprovalFromWebview): void {
    switch (message.type) {
      case "approve": {
        const pending = typeof message.id === "string" ? this.pending.get(message.id) : undefined;
        const option = pending?.options.find((candidate) => candidate.optionId === message.optionId);
        if (pending && option) {
          this.finish(message.id, option.optionId, outcome(option.kind, pending.title));
        }
        break;
      }
      case "reviewDiff": {
        const pending = typeof message.id === "string" ? this.pending.get(message.id) : undefined;
        const diff = pending && Number.isInteger(message.index) ? pending.diffs[message.index] : undefined;
        if (diff) {
          void this.diffs.review(message.id, diff);
        }
        break;
      }
      case "viewDiff": {
        const diffs = typeof message.toolId === "string" ? this.toolDiffs.get(message.toolId) : undefined;
        const diff = diffs && Number.isInteger(message.index) ? diffs[message.index] : undefined;
        if (diff) {
          void this.diffs.view(message.toolId, diff);
        }
        break;
      }
    }
  }

  /** Keeps the diff of a finished edit so its tool block can show it. */
  toolUpdate(update: SessionUpdate): void {
    // A pending call's diff is reviewed from its approval card.
    if (!update.toolCallId || update.status === "pending") {
      return;
    }
    const diffs = diffBlocks(update.content);
    if (!diffs.length) {
      return;
    }
    this.toolDiffs.delete(update.toolCallId);
    this.toolDiffs.set(update.toolCallId, diffs);
    for (const oldest of this.toolDiffs.keys()) {
      if (this.toolDiffs.size <= MAX_TOOL_DIFFS) {
        break;
      }
      this.toolDiffs.delete(oldest);
    }
    this.host.post({
      type: "toolDiffs",
      id: update.toolCallId,
      files: diffs.map((diff) => vscode.workspace.asRelativePath(diff.path)),
    });
  }

  /** Answers every waiting request of `group`, or of every group, with `cancelled`. */
  cancelAll(group?: string): void {
    for (const [id, pending] of [...this.pending]) {
      if (group === undefined || pending.group === group) {
        this.finish(id, undefined, "Request expired");
      }
    }
  }

  /** Forgets the chat's approvals and diffs for a new session. */
  reset(): void {
    this.cancelAll(CHAT_GROUP);
    this.toolDiffs.clear();
    this.diffs.forgetViewed();
  }

  dispose(): void {
    this.cancelAll();
    for (const registration of this.registrations) {
      registration.dispose();
    }
    this.diffs.dispose();
  }

  /** Accept or Reject from the title of a review diff editor. */
  private fromEditor(argument: unknown, kind: "allow_once" | "reject_once"): void {
    let uri = argument instanceof vscode.Uri ? argument : undefined;
    if (!uri) {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      uri = input instanceof vscode.TabInputTextDiff ? input.modified : undefined;
    }
    const id = uri ? this.diffs.approvalOf(uri) : undefined;
    const pending = id ? this.pending.get(id) : undefined;
    if (!id || !pending) {
      void vscode.window.showInformationMessage("This edit is no longer waiting for approval.");
      return;
    }
    const option = pending.options.find((candidate) => candidate.kind === kind);
    if (!option) {
      void vscode.window.showInformationMessage("Crumb did not offer that choice for this edit. Answer it in the chat.");
      return;
    }
    this.finish(id, option.optionId, outcome(option.kind, pending.title));
  }

  private finish(id: string, answer: PermissionAnswer, text: string): void {
    const pending = this.pending.get(id);
    if (!pending) {
      return;
    }
    this.pending.delete(id);
    pending.resolve(answer);
    this.host.post({ type: "approvalResolved", id, outcome: text });
    void this.diffs.close(id);
  }
}

/** The line a resolved card shows, as the terminal reports it. */
function outcome(kind: string, title: string): string {
  if (kind === "allow_once") {
    return "Tool allowed once";
  }
  if (kind === "allow_always") {
    return `Tool allowed · saved for this project: always allow ${title}`;
  }
  return "Tool denied";
}

/** What a card shows of the call's input: its command, else the raw input. */
function describeInput(call: SessionUpdate): { command?: string; input?: string } {
  const input = call.rawInput as { command?: unknown } | undefined;
  if (input && typeof input.command === "string") {
    return { command: input.command };
  }
  // Crumb's own edits are shown as their files. It leaves out the diff of
  // sensitive files, so their content is not shown from the raw input either.
  if (isEditTool(call.title) || (Array.isArray(call.content) && call.content.some((block) => block.type === "diff"))) {
    return {};
  }
  if (input === undefined || input === null) {
    return {};
  }
  let text: string;
  try {
    text = JSON.stringify(input, null, 2);
  } catch {
    return {};
  }
  return { input: text.length > MAX_INPUT ? `${text.slice(0, MAX_INPUT)}\n… (cut)` : text };
}

/** Crumb's own file-editing tools, whose calls carry a diff. */
function isEditTool(name: string | undefined): boolean {
  return name === "write_file" || name === "edit_file";
}
