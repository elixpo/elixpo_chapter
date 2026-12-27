import { expect, test } from "vitest";
import { compare, compareWords, countChanges, diffRows } from "@/lib/diff";

/** Applies the edits, which must give back both texts exactly. */
function check(a: string[], b: string[], max?: number) {
  const ops = compare(a, b, max);
  expect(ops.flatMap(([kind, i]) => (kind === "add" ? [] : [a[i]]))).toEqual(a);
  expect(ops.flatMap(([kind, , j]) => (kind === "del" ? [] : [b[j]]))).toEqual(b);
  for (const [kind, i, j] of ops) if (kind === "same") expect(a[i]).toBe(b[j]);
  return ops.filter(([kind]) => kind !== "same").length;
}

/** The fewest edits, worked out the slow and obvious way. */
function fewest(a: string[], b: string[]) {
  const row = Array.from({ length: b.length + 1 }, () => 0);
  for (const x of a) {
    let corner = 0;
    b.forEach((y, j) => {
      const above = row[j + 1];
      row[j + 1] = x === y ? corner + 1 : Math.max(above, row[j]);
      corner = above;
    });
  }
  return a.length + b.length - 2 * row[b.length];
}

test("every diff rebuilds both texts and has the fewest edits", () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 600; round++) {
    const make = () => Array.from({ length: random(14) }, () => "abcd"[random(4)]);
    const a = make();
    const b = round % 2 ? make() : a.filter(() => random(4) > 0);
    expect(check(a, b), `${a.join("")} to ${b.join("")}`).toBe(fewest(a, b));
  }
});

test("a very large change is still correct, only coarser", () => {
  const a = Array.from({ length: 6000 }, (_, i) => `old ${i}`);
  const b = Array.from({ length: 6000 }, (_, i) => `new ${i}`);
  const started = Date.now();
  expect(check(["same", ...a, "end"], ["same", ...b, "end"])).toBe(12_000);
  expect(Date.now() - started).toBeLessThan(3000);
  check([..."abcabba"], [..."cbabac"], 2);
});

test("changed words are marked, and unlike lines are marked whole", () => {
  const [left, right] = compareWords("The quick brown fox jumps", "The quick red fox leaps");
  expect(left.filter((p) => p.changed).map((p) => p.text)).toEqual(["brown", "jumps"]);
  expect(right.filter((p) => p.changed).map((p) => p.text)).toEqual(["red", "leaps"]);
  expect(compareWords("alpha beta", "1234 5678")).toEqual([
    [{ text: "alpha beta", changed: true }],
    [{ text: "1234 5678", changed: true }],
  ]);
});

test("rows pair replaced lines and keep both line numbers", () => {
  const rows = diffRows("a\nold line here\nc\nd", "a\nnew line here\nextra\nc\r\nd");
  expect(rows.map((r) => [r.same, r.left?.line, r.right?.line])).toEqual([
    [true, 1, 1],
    [false, 2, 2],
    [false, undefined, 3],
    [true, 3, 4],
    [true, 4, 5],
  ]);
  expect(countChanges(rows)).toEqual({ added: 2, removed: 1 });
  expect(diffRows("x", "x").every((r) => r.same)).toBe(true);
  expect(countChanges(diffRows("", "a\nb"))).toEqual({ added: 2, removed: 1 });
});
