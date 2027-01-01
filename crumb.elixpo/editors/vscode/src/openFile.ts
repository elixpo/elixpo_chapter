// The editor's open file, sent with each message as a short note so Crumb
// knows what "this file" means without the user attaching it. Only the path and
// the selected lines go along, never the contents.

const NOTE = /\s*<editor-context>[\s\S]*?<\/editor-context>\s*/g;

/** Selected lines, 1-based and inclusive. */
export interface Lines {
  start: number;
  end: number;
}

/** The note for the open file at `path`, or `undefined` when there is none. */
export function openFileNote(path: string | undefined, lines?: Lines): string | undefined {
  if (!path) {
    return undefined;
  }
  let where = "";
  if (lines) {
    where = lines.start === lines.end ? ` with line ${lines.start} selected` : ` with lines ${lines.start}-${lines.end} selected`;
  }
  return `<editor-context>The user has \`${path}\` open in the editor${where}. "This file" means that file; read it when the question needs it.</editor-context>`;
}

/** A sent message without the open-file note, as the user typed it. */
export function withoutOpenFileNote(text: string): string {
  return text.replace(NOTE, (match, offset: number, whole: string) =>
    offset === 0 || offset + match.length === whole.length ? "" : "\n\n",
  );
}

/** Attached file contents, as Crumb joins them onto the message it saves. */
const CONTEXT_BLOCK = /\n*<context uri="([^"]*)">\n[\s\S]*?\n<\/context>/g;
/** Attached files sent as links, at the end of the saved message. */
const TRAILING_LINKS = /(?:\n\n\[[^\]\n]+\]\((?:file|untitled|vscode-[a-z-]+):[^)\s]*\))+\s*$/;

/**
 * A replayed user message as the user typed it, plus the names of the files
 * that were attached to it: Crumb saves attachments inside the message text.
 */
export function replayedUserMessage(raw: string): { text: string; files: string[] } {
  const files: string[] = [];
  let text = withoutOpenFileNote(raw).replace(CONTEXT_BLOCK, (_match, uri: string) => {
    files.push(fileName(uri));
    return "";
  });
  const links = TRAILING_LINKS.exec(text);
  if (links) {
    for (const match of links[0].matchAll(/\[([^\]\n]+)\]/g)) {
      files.push(fileName(match[1]));
    }
    text = text.slice(0, links.index);
  }
  return { text: text.trim(), files: [...new Set(files)] };
}

function fileName(uri: string): string {
  const clean = uri.replace(/[?#].*$/, "").replace(/\/+$/, "");
  try {
    return decodeURIComponent(clean.slice(clean.lastIndexOf("/") + 1)) || clean;
  } catch {
    return clean.slice(clean.lastIndexOf("/") + 1) || clean;
  }
}
