/** A line diff with the changed words marked. */

export interface Piece {
  text: string;
  changed: boolean;
}
export interface Side {
  /** The line number, from 1. */
  line: number;
  pieces: Piece[];
}
/** One row of a side by side view. A row without `left` was added, one without `right` was removed. */
export interface Row {
  same: boolean;
  left?: Side;
  right?: Side;
}

type Op = [kind: "same" | "del" | "add", a: number, b: number];

/** Edits beyond this are shown as one block that was replaced. It is still correct, only less fine. */
const MAX_EDITS = 1500;

/** Myers' algorithm: the shortest list of removals and additions that turns `a` into `b`. */
export function compare(a: string[], b: string[], maxEdits = MAX_EDITS): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: Op[] = [];
  for (let i = 0; i < start; i++) out.push(["same", i, i]);
  out.push(...middle(a, b, start, endA, endB, maxEdits));
  for (let i = 0; endA + i < a.length; i++) out.push(["same", endA + i, endB + i]);
  return out;
}

function middle(a: string[], b: string[], start: number, endA: number, endB: number, maxEdits: number): Op[] {
  const n = endA - start;
  const m = endB - start;
  const replaced = (): Op[] => [
    ...Array.from({ length: n }, (_, i): Op => ["del", start + i, start]),
    ...Array.from({ length: m }, (_, i): Op => ["add", endA, start + i]),
  ];
  if (!n || !m) return replaced();
  const limit = Math.min(n + m, maxEdits);
  // reach[k + limit + 1] is how far along `a` the best path on diagonal k gets.
  const reach = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    // Only the diagonals this round can read are kept.
    trace.push(reach.slice(limit + 1 - d - 1, limit + 1 + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const at = k + limit + 1;
      let x = k === -d || (k !== d && reach[at - 1] < reach[at + 1]) ? reach[at + 1] : reach[at - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[start + x] === b[start + y]) {
        x++;
        y++;
      }
      reach[at] = x;
      if (x >= n && y >= m) return walkBack(trace, n, m, start);
    }
  }
  return replaced();
}

function walkBack(trace: Int32Array[], n: number, m: number, start: number): Op[] {
  const out: Op[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d--) {
    const before = trace[d];
    const read = (k: number) => before[k + d + 1];
    const k = x - y;
    const down = k === -d || (k !== d && read(k - 1) < read(k + 1));
    const fromX = d ? (down ? read(k + 1) : read(k - 1)) : 0;
    const fromY = d ? fromX - (down ? k + 1 : k - 1) : 0;
    // The run of equal lines that followed this edit.
    const edge = d ? fromX + (down ? 0 : 1) : 0;
    while (x > edge) {
      x--;
      y--;
      out.push(["same", start + x, start + y]);
    }
    if (d) {
      out.push(down ? ["add", start + fromX, start + fromY] : ["del", start + fromX, start + fromY]);
      x = fromX;
      y = fromY;
    }
  }
  return out.reverse();
}

const words = (line: string) => line.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];

/** Marks what changed inside a line. Lines with little in common are marked whole. */
export function compareWords(before: string, after: string): [Piece[], Piece[]] {
  const whole = (text: string): Piece[] => (text ? [{ text, changed: true }] : []);
  const a = words(before);
  const b = words(after);
  if (a.length + b.length > 4000) return [whole(before), whole(after)];
  const ops = compare(a, b, 400);
  const kept = ops.reduce((sum, [kind, i]) => sum + (kind === "same" && a[i].trim() ? a[i].length : 0), 0);
  if (kept < Math.max(before.trim().length, after.trim().length) * 0.3) return [whole(before), whole(after)];
  const left: Piece[] = [];
  const right: Piece[] = [];
  const push = (side: Piece[], text: string, changed: boolean) => {
    const last = side[side.length - 1];
    if (last?.changed === changed) last.text += text;
    else side.push({ text, changed });
  };
  for (const [kind, i, j] of ops) {
    if (kind !== "add") push(left, a[i], kind === "del");
    if (kind !== "del") push(right, b[j], kind === "add");
  }
  return [left, right];
}

/** Rows for showing two texts next to each other. Removed lines are paired with the lines that replaced them. */
export function diffRows(before: string, after: string): Row[] {
  const a = before.split(/\r\n|\r|\n/);
  const b = after.split(/\r\n|\r|\n/);
  const plain = (text: string): Piece[] => [{ text, changed: false }];
  const rows: Row[] = [];
  let removed: number[] = [];
  let added: number[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      const left = removed[i];
      const right = added[i];
      const [old, now] =
        left !== undefined && right !== undefined
          ? compareWords(a[left], b[right])
          : [plain(a[left] ?? ""), plain(b[right] ?? "")];
      rows.push({
        same: false,
        left: left === undefined ? undefined : { line: left + 1, pieces: old },
        right: right === undefined ? undefined : { line: right + 1, pieces: now },
      });
    }
    removed = [];
    added = [];
  };
  for (const [kind, i, j] of compare(a, b)) {
    if (kind === "del") removed.push(i);
    else if (kind === "add") added.push(j);
    else {
      flush();
      rows.push({
        same: true,
        left: { line: i + 1, pieces: plain(a[i]) },
        right: { line: j + 1, pieces: plain(b[j]) },
      });
    }
  }
  flush();
  return rows;
}

export const countChanges = (rows: Row[]) => ({
  added: rows.filter((row) => !row.same && row.right).length,
  removed: rows.filter((row) => !row.same && row.left).length,
});
