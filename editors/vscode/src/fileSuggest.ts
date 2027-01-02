// The composer's inline `@` file suggestions: which workspace files match
// what was typed after `@`, best first. Pure, so the tests load it without
// VS Code; chatView.ts feeds it the workspace's files and open editors.

/** One row of the `@` popup. `path` is workspace-relative and is how a pick names the file. */
export interface FileSuggestion {
  name: string;
  folder: string;
  path: string;
}

/** Rows sent for one query. */
export const MAX_SUGGESTIONS = 50;

/**
 * Files Crumb never lists or attaches, by file name: environment files,
 * SOPS files, private keys and SSH identities.
 */
export function isSecretName(fileName: string): boolean {
  const name = fileName.toLowerCase();
  return (
    name.startsWith(".env") ||
    name === ".sops.yaml" ||
    name === ".sops.yml" ||
    /\.sops\.(ya?ml|json|env|ini)$/.test(name) ||
    name.endsWith(".pem") ||
    name.endsWith(".key") ||
    name.startsWith("id_")
  );
}

/** A workspace-relative path (forward slashes) as a suggestion row. */
export function toSuggestion(relative: string): FileSuggestion {
  const clean = relative.replace(/\\/g, "/");
  const cut = clean.lastIndexOf("/");
  return { name: clean.slice(cut + 1), folder: cut < 0 ? "" : clean.slice(0, cut), path: clean };
}

/** Whether every character of `query` appears in `text` in order. */
function subsequence(query: string, text: string): boolean {
  let at = 0;
  for (const char of text) {
    if (char === query[at]) {
      at++;
      if (at === query.length) {
        return true;
      }
    }
  }
  return query.length === 0;
}

/** Lower is better; undefined when the file does not match. */
function score(file: FileSuggestion, query: string): number | undefined {
  const name = file.name.toLowerCase();
  const path = file.path.toLowerCase();
  if (name === query) {
    return 0;
  }
  if (name.startsWith(query)) {
    return 1;
  }
  if (name.includes(query)) {
    return 2;
  }
  if (path.includes(query)) {
    return 3;
  }
  return subsequence(query, path) ? 4 : undefined;
}

/**
 * The files to show for `query` (the text typed after `@`). An empty query
 * lists the recently opened files first, in their order, then the rest by
 * path. Otherwise name matches come before path matches, which come before
 * loose (in-order letter) matches; ties go to recent files, then shorter
 * paths. Secret files are never listed.
 */
export function rankFiles(
  files: readonly FileSuggestion[],
  query: string,
  recent: readonly string[] = [],
  limit = MAX_SUGGESTIONS,
): FileSuggestion[] {
  const wanted = query.trim().toLowerCase();
  const recentRank = new Map(recent.map((path, index) => [path, index]));
  const rankOf = (file: FileSuggestion) => recentRank.get(file.path) ?? Number.MAX_SAFE_INTEGER;
  const safe = files.filter((file) => !isSecretName(file.name));
  if (!wanted) {
    return [...safe]
      .sort((a, b) => rankOf(a) - rankOf(b) || a.path.localeCompare(b.path))
      .slice(0, limit);
  }
  return safe
    .map((file) => ({ file, score: score(file, wanted) }))
    .filter((entry): entry is { file: FileSuggestion; score: number } => entry.score !== undefined)
    .sort(
      (a, b) =>
        a.score - b.score ||
        rankOf(a.file) - rankOf(b.file) ||
        a.file.path.length - b.file.path.length ||
        a.file.path.localeCompare(b.file.path),
    )
    .slice(0, limit)
    .map((entry) => entry.file);
}
