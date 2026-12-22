import type { bankLine } from "../db/schema/index.js";
import { cents } from "../loads/store.js";

// Which items of the books a statement line most likely is (decision BK3).
// Only proposals: a person confirms each.

type LineRow = typeof bankLine.$inferSelect;

export type Item = {
  item: string;
  // The day it is about, and what it says now.
  on: string;
  memo: string;
  source: { kind: string; id: string } | null;
  // In cents: in the books, seen by the bank, and what is left between them.
  booked: number;
  cleared: number;
  left: number;
  // What the record behind it changed by since it was first matched.
  changedBy: number;
  // What the books have of it on any day, those after `through` too.
  ever: number;
};

export function groupBy<T, K>(xs: Iterable<T>, key: (x: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const x of xs) {
    const k = key(x);
    const list = out.get(k);
    if (list) list.push(x);
    else out.set(k, [x]);
  }
  return out;
}

export type Suggestion = {
  line: LineRow;
  items: Item[];
  // What the suggestion rests on: a number both sides show, the only item of
  // that amount, the nearest of several, or several items of one day.
  because: "reference" | "only" | "nearest" | "together" | "history" | null;
  // Where a line like it went before, when the books have nothing for it.
  difference: { accountId: string } | null;
};

const tokens = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .map((w) => w.replace(/^0+(?=\d)/, ""))
      .filter((w) => w.length >= 3),
  );
const numbered = (w: string) => /\d{3}/.test(w);
const dayNumber = (day: string) => Date.parse(day) / 86_400_000;
// A description without its numbers and dates.
export const gist = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z]+/g, " ")
    .trim();

// A check may be cashed months later; the bank is seldom ahead of the books.
const LATE = 180;
const EARLY = 7;
const TOGETHER = 10;
// Of many items of one amount, how many of the nearest are looked at.
const NEAREST = 50;
// The most items one match takes.
const GROUP = 500;

type Known = { item: Item; day: number; words: Set<string> };
type Group = { left: number; count: number; items: Item[] };

// The first place in a list sorted by day that is not before the day.
function from(list: Known[], day: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if ((list[mid] as Known).day < day) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// `rivals`: how many open lines of the account have an amount, those not among
// `lines` too.
export function suggest(
  lines: LineRow[],
  all: Item[],
  history: Map<string, string> = new Map(),
  rivals: Map<number, number> = new Map(),
): Suggestion[] {
  // A void whose original the bank has not had either: neither will come.
  const sourceOf = (i: Item) => `${i.source?.kind}:${i.source?.id}`;
  const bySource = groupBy(
    all.filter((i) => i.source),
    sourceOf,
  );
  const undone = (i: Item) =>
    i.item.endsWith(":void") && (bySource.get(sourceOf(i)) ?? []).some((x) => x !== i && x.left === -i.left);
  const items = all.filter((i) => !undone(i));

  const seen = lines.map((l) => ({
    line: l,
    cents: cents(l.amount),
    day: dayNumber(l.postedOn),
    words: tokens(`${l.description} ${l.reference ?? ""}`),
  }));
  const mine = new Map<number, number>();
  for (const l of seen) mine.set(l.cents, (mine.get(l.cents) ?? 0) + 1);
  // Items of the amounts asked about, by day, and by the numbers they show.
  const amounts = new Map<number, { list: Known[]; numbers: Map<string, Known[]> }>();
  const asked = items.filter((i) => mine.has(i.left));
  for (const [amount, group] of groupBy(asked, (i) => i.left)) {
    const list = group
      .map((item) => ({ item, day: dayNumber(item.on), words: tokens(item.memo) }))
      .sort((a, b) => a.day - b.day);
    const numbers = new Map<string, Known[]>();
    for (const k of list) {
      for (const w of k.words) {
        if (!numbered(w)) continue;
        const same = numbers.get(w);
        if (same) same.push(k);
        else numbers.set(w, [k]);
      }
    }
    amounts.set(amount, { list, numbers });
  }

  // What each day comes to, whole and by kind of record.
  const taken = new Set<Item>();
  const groups = new Map<string, Group>();
  const kinds = new Set<string>([""]);
  const keysOf = (i: Item) => {
    const day = `${dayNumber(i.on)} ${Math.sign(i.left)}`;
    return [`${day} ${i.source?.kind ?? "entry"}`, `${day} `];
  };
  for (const i of items) {
    kinds.add(i.source?.kind ?? "entry");
    for (const key of keysOf(i)) {
      const g = groups.get(key) ?? { left: 0, count: 0, items: [] };
      g.left += i.left;
      g.count += 1;
      g.items.push(i);
      groups.set(key, g);
    }
  }

  const out = new Map<string, Suggestion>();
  const settle = (line: LineRow, its: Item[], because: Suggestion["because"]) => {
    for (const i of its) {
      taken.add(i);
      for (const key of keysOf(i)) {
        const g = groups.get(key) as Group;
        g.left -= i.left;
        g.count -= 1;
      }
    }
    out.set(line.id, { line, items: its, because, difference: null });
  };
  const best = (l: (typeof seen)[number], among: Iterable<Known>) => {
    let top: { k: Known; words: number; gap: number } | undefined;
    for (const k of among) {
      if (taken.has(k.item) || k.day > l.day + EARLY || k.day < l.day - LATE) continue;
      let words = 0;
      for (const w of k.words) if (l.words.has(w)) words++;
      const gap = Math.abs(l.day - k.day);
      if (!top || words > top.words || (words === top.words && gap < top.gap)) top = { k, words, gap };
    }
    return top?.k.item;
  };

  // Those that share a number first, so that no other line takes their item.
  for (const l of seen) {
    const numbers = amounts.get(l.cents)?.numbers;
    if (!numbers) continue;
    const item = best(
      l,
      [...l.words].filter(numbered).flatMap((w) => (numbers.get(w) ?? []).slice(0, 1000)),
    );
    if (item) settle(l.line, [item], "reference");
  }
  for (const l of seen) {
    const list = amounts.get(l.cents)?.list;
    if (out.has(l.line.id) || !list) continue;
    // The nearest that are free, walking out from the line's day.
    const near: Known[] = [];
    let after = from(list, l.day);
    let before = after - 1;
    while (near.length < NEAREST) {
      const b = list[before];
      const a = list[after];
      const canB = b !== undefined && b.day >= l.day - LATE;
      const canA = a !== undefined && a.day <= l.day + EARLY;
      if (!canA && !canB) break;
      const next = canA && (!canB || a.day - l.day <= l.day - b.day) ? a : (b as Known);
      if (next === a) after++;
      else before--;
      if (!taken.has(next.item)) near.push(next);
    }
    const item = best(l, near);
    if (!item) continue;
    const inReach = from(list, l.day + EARLY + 1) - from(list, l.day - LATE);
    const alone = inReach === 1 && Math.max(mine.get(l.cents) ?? 1, rivals.get(l.cents) ?? 1) === 1;
    settle(l.line, [item], alone ? "only" : "nearest");
  }
  // One deposit of several checks, or one draft for several bills: the nearest
  // day, before the bank's own sooner than after it.
  for (const l of seen) {
    if (out.has(l.line.id)) continue;
    const near = Array.from({ length: TOGETHER + 1 }, (_, gap) =>
      gap > 0 && gap <= EARLY ? [l.day - gap, l.day + gap] : [l.day - gap],
    ).flat();
    const found = near
      .flatMap((day) => [...kinds].map((kind) => groups.get(`${day} ${Math.sign(l.cents)} ${kind}`)))
      .find((g) => g && g.count > 1 && g.count <= GROUP && g.left === l.cents);
    if (found) {
      settle(
        l.line,
        found.items.filter((i) => !taken.has(i)),
        "together",
      );
    }
  }
  return lines.map((line) => {
    const accountId = history.get(gist(line.description));
    return (
      out.get(line.id) ??
      (accountId
        ? { line, items: [], because: "history", difference: { accountId } }
        : { line, items: [], because: null, difference: null })
    );
  });
}
