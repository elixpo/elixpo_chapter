// Context the user attaches to the next prompt: editor selections and
// workspace files, shown as chips in the composer and sent as ACP content
// blocks.
//
// Crumb (`crumb acp`) turns an embedded `resource` into
// `<context uri="...">text</context>` and a `resource_link` into a Markdown
// link `[name](uri)`. It does not read linked files itself, so small text
// files go as embedded resources and only large or binary files go as links.

import * as path from "path";
import { TextDecoder } from "util";
import * as vscode from "vscode";
import { ContentBlock } from "./acpClient";
import { isSecretName } from "./fileSuggest";

/** Files above this size, and selections above it, are not embedded. */
const MAX_EMBED_BYTES = 200 * 1024;
/** Files listed in the `@` picker. */
const MAX_PICKER_FILES = 5_000;
/** Bytes checked for NUL when deciding whether a file is binary. */
const BINARY_SNIFF_BYTES = 8_000;

export interface ContextItem {
  id: string;
  kind: "selection" | "file" | "text" | "image";
  uri: vscode.Uri;
  /** For images: the type of the base64 data in `text`. */
  mimeType?: string;
  /** Short chip text, such as `main.rs:10-20`. */
  label: string;
  /** Longer text for the chip's tooltip, such as the relative path. */
  detail: string;
  /** For selections: the 1-based line range and the text, taken when added. */
  startLine?: number;
  endLine?: number;
  text?: string;
}

/** What the webview gets for each chip. */
export interface ContextChip {
  id: string;
  kind: string;
  label: string;
  detail: string;
  /** For images: a `data:` URL the webview can show. */
  preview?: string;
}

/** The items attached to the next prompt. */
export class ContextStore implements vscode.Disposable {
  private items: ContextItem[] = [];
  private nextId = 1;
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  get isEmpty(): boolean {
    return this.items.length === 0;
  }

  chips(): ContextChip[] {
    return this.items.map((item) => ({
      id: item.id,
      kind: item.kind,
      label: item.label,
      detail: item.detail,
      preview: imagePreview(item),
    }));
  }

  /** Adds an item unless the same file or range is already attached. */
  add(item: Omit<ContextItem, "id">): void {
    const key = itemKey(item);
    if (this.items.some((existing) => itemKey(existing) === key)) {
      return;
    }
    this.items.push({ ...item, id: String(this.nextId++) });
    this.changed.fire();
  }

  /** The id of the attached whole file at `uri`, if it is attached. */
  fileId(uri: vscode.Uri): string | undefined {
    const key = uri.toString();
    return this.items.find((item) => item.kind === "file" && item.uri.toString() === key)?.id;
  }

  remove(id: string): void {
    const before = this.items.length;
    this.items = this.items.filter((item) => item.id !== id);
    if (this.items.length !== before) {
      this.changed.fire();
    }
  }

  /** Removes and returns every item, for sending. */
  take(): ContextItem[] {
    const items = this.items;
    this.items = [];
    if (items.length) {
      this.changed.fire();
    }
    return items;
  }

  /** Puts items back after a prompt failed, if nothing new was attached. */
  restore(items: ContextItem[]): void {
    if (items.length && this.items.length === 0) {
      this.items = items;
      this.changed.fire();
    }
  }

  dispose(): void {
    this.changed.dispose();
  }
}

export function imagePreview(item: Omit<ContextItem, "id">): string | undefined {
  return item.kind === "image" && item.text ? `data:${item.mimeType ?? "image/png"};base64,${item.text}` : undefined;
}

function itemKey(item: Omit<ContextItem, "id">): string {
  return `${item.kind}|${item.uri.toString()}|${item.startLine ?? ""}-${item.endLine ?? ""}`;
}

/** Files Crumb never attaches: environment files, SOPS files, keys and SSH identities. */
export function isSecretFile(uri: vscode.Uri): boolean {
  return isSecretName(path.posix.basename(uri.path));
}

const SECRET_MESSAGE = "Crumb does not attach secret files such as .env files, SOPS files, keys or SSH identities.";

/** The selection of `editor` as an item, or a message saying why not. */
export function selectionItem(editor: vscode.TextEditor | undefined): Omit<ContextItem, "id"> | string {
  if (!editor || editor.selection.isEmpty) {
    return "Select some text in an editor first.";
  }
  const document = editor.document;
  if (document.uri.scheme !== "file" && document.uri.scheme !== "untitled") {
    return "Crumb can only attach selections from files.";
  }
  if (isSecretFile(document.uri)) {
    return SECRET_MESSAGE;
  }
  const selection = editor.selection;
  // A selection that ends at the start of a line does not include that line.
  const lastLine =
    selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line - 1 : selection.end.line;
  const text = document.getText(selection);
  if (Buffer.byteLength(text, "utf8") > MAX_EMBED_BYTES) {
    return "The selection is too large to attach (over 200 KB). Attach the file instead.";
  }
  const startLine = selection.start.line + 1;
  const endLine = lastLine + 1;
  const lines = startLine === endLine ? `${startLine}` : `${startLine}-${endLine}`;
  const name = path.posix.basename(document.uri.path) || "selection";
  return {
    kind: "selection",
    uri: document.uri,
    label: `${name}:${lines}`,
    detail: `${displayPath(document.uri)}, lines ${lines}`,
    startLine,
    endLine,
    text,
  };
}

/** A file as an item, or a message saying why not. */
export async function fileItem(uri: vscode.Uri): Promise<Omit<ContextItem, "id"> | string> {
  if (uri.scheme !== "file" && uri.scheme !== "untitled") {
    return "Crumb can only attach files from disk.";
  }
  if (isSecretFile(uri)) {
    return SECRET_MESSAGE;
  }
  if (uri.scheme === "file") {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.type & vscode.FileType.Directory) {
        return "Crumb attaches files, not folders.";
      }
    } catch {
      return `${displayPath(uri)} was not found.`;
    }
  }
  return {
    kind: "file",
    uri,
    label: path.posix.basename(uri.path) || displayPath(uri),
    detail: displayPath(uri),
  };
}

/** The current selection, for `@selection` and the command. */
export function activeEditor(): vscode.TextEditor | undefined {
  const active = vscode.window.activeTextEditor;
  if (active && !active.selection.isEmpty) {
    return active;
  }
  return vscode.window.visibleTextEditors.find((editor) => !editor.selection.isEmpty) ?? active;
}

interface PickItem extends vscode.QuickPickItem {
  uri?: vscode.Uri;
  selection?: boolean;
}

/** The `@` picker: the current selection and workspace files. */
export async function pickContext(): Promise<Omit<ContextItem, "id"> | string | undefined> {
  const editor = activeEditor();
  const selection = selectionItem(editor);
  const items = (async (): Promise<PickItem[]> => {
    const picks: PickItem[] = [];
    if (typeof selection !== "string") {
      picks.push({ label: "@selection", description: selection.label, detail: selection.detail, selection: true });
    }
    const files = await vscode.workspace.findFiles("**/*", excludeGlob(), MAX_PICKER_FILES);
    const sorted = files
      .filter((uri) => !isSecretFile(uri))
      .map((uri) => ({ uri, relative: vscode.workspace.asRelativePath(uri) }))
      .sort((a, b) => a.relative.localeCompare(b.relative));
    if (picks.length && sorted.length) {
      picks.push({ label: "Files", kind: vscode.QuickPickItemKind.Separator });
    }
    for (const { uri, relative } of sorted) {
      const directory = path.posix.dirname(relative);
      picks.push({ label: path.posix.basename(uri.path), description: directory === "." ? "" : directory, uri });
    }
    return picks;
  })();
  const picked = await vscode.window.showQuickPick(items, {
    title: "Attach to Crumb",
    placeHolder: "Attach the current selection or a file",
    matchOnDescription: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.selection) {
    return selection;
  }
  return picked.uri ? fileItem(picked.uri) : undefined;
}

/** Files listed for the inline `@` suggestions. */
const MAX_SUGGEST_FILES = 20_000;

/**
 * The workspace's files for the inline `@` suggestions: `files.exclude` and
 * `search.exclude` apply, build output is left out, and secret files are
 * never listed.
 */
export async function suggestableFiles(): Promise<vscode.Uri[]> {
  const files = await vscode.workspace.findFiles(
    "**/*",
    excludeGlob(["**/target/**", "**/out/**", "**/dist/**"]),
    MAX_SUGGEST_FILES,
  );
  return files.filter((uri) => !isSecretFile(uri));
}

/** `files.exclude` and `search.exclude`, plus folders and secrets nobody wants listed. */
function excludeGlob(extra: string[] = []): string {
  const patterns = new Set([
    "**/.git/**",
    "**/node_modules/**",
    "**/.env*",
    "**/.sops.y*ml",
    "**/*.sops.*",
    "**/*.pem",
    "**/*.key",
    "**/id_*",
    ...extra,
  ]);
  for (const section of ["files.exclude", "search.exclude"]) {
    const settings = vscode.workspace.getConfiguration().get<Record<string, unknown>>(section) ?? {};
    for (const [pattern, enabled] of Object.entries(settings)) {
      // Brace groups cannot nest inside the combined pattern.
      if (enabled === true && !/[{},]/.test(pattern)) {
        patterns.add(pattern);
      }
    }
  }
  return `{${[...patterns].join(",")}}`;
}

/** The ACP content blocks for `items`, reading files as they are now. */
export async function contextBlocks(items: ContextItem[]): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [];
  for (const item of items) {
    if (item.kind === "text") {
      blocks.push({ type: "resource", resource: { uri: item.uri.toString(), text: item.text ?? "" } });
    } else if (item.kind === "image") {
      blocks.push({ type: "image", data: item.text ?? "", mimeType: item.mimeType ?? "image/png" });
    } else if (item.kind === "selection") {
      const fragment = item.startLine === item.endLine ? `L${item.startLine}` : `L${item.startLine}-${item.endLine}`;
      blocks.push({
        type: "resource",
        resource: { uri: item.uri.with({ fragment }).toString(), text: item.text ?? "" },
      });
    } else {
      blocks.push(await fileBlock(item.uri));
    }
  }
  return blocks;
}

/** A file's text from its open editor or from disk, else a link to it. */
async function fileBlock(uri: vscode.Uri): Promise<ContentBlock> {
  const link: ContentBlock = { type: "resource_link", uri: uri.toString(), name: displayPath(uri) };
  const open = vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString());
  if (open) {
    const text = open.getText();
    return Buffer.byteLength(text, "utf8") > MAX_EMBED_BYTES ? link : { type: "resource", resource: { uri: uri.toString(), text } };
  }
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    if (stat.size > MAX_EMBED_BYTES) {
      return link;
    }
    const bytes = await vscode.workspace.fs.readFile(uri);
    if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
      return link;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { type: "resource", resource: { uri: uri.toString(), text } };
  } catch {
    // Unreadable or not UTF-8: let the agent decide whether to open it.
    return link;
  }
}

/** The file shown in `editor`, for the composer's open-file chip; undefined for output, git and other views. */
export function editorFile(editor: vscode.TextEditor | undefined): vscode.Uri | undefined {
  const uri = editor?.document.uri;
  return uri && (uri.scheme === "file" || uri.scheme === "untitled") ? uri : undefined;
}

export function displayPath(uri: vscode.Uri): string {
  return uri.scheme === "file" ? vscode.workspace.asRelativePath(uri) : uri.toString(true);
}
