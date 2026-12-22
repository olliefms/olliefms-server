import { describe, expect, it } from "vitest";
import { type Item, suggest } from "../../src/accounting/bankSuggest.js";

let n = 0;
const item = (left: number, on: string, memo: string): Item => ({
  item: `entry:${++n}`,
  on,
  memo,
  source: null,
  booked: left,
  cleared: 0,
  left,
  changedBy: 0,
  ever: left,
});
const line = (amount: number, postedOn: string, description: string, reference: string | null = null) =>
  ({ id: `l${++n}`, amount: (amount / 100).toFixed(2), postedOn, description, reference }) as Parameters<
    typeof suggest
  >[0][number];

describe("what a statement line most likely is", () => {
  it("goes by the number first, whatever line comes first", () => {
    const a = item(-5000, "2026-11-01", "Paid Acme (1041)");
    const b = item(-5000, "2026-11-08", "Paid Bolt (1042)");
    const got = suggest(
      [line(-5000, "2026-11-09", "DRAFT"), line(-5000, "2026-11-10", "CHECK 001042")],
      [a, b],
    );
    expect(got.map((s) => [s.items[0]?.item, s.because])).toEqual([
      [a.item, "nearest"],
      [b.item, "reference"],
    ]);
  });
  it("offers an item once, the nearest day first, and none long after the bank", () => {
    const old = item(2000, "2026-10-01", "Deposit");
    const near = item(2000, "2026-11-02", "Deposit");
    const later = item(700, "2026-12-20", "Deposit");
    const got = suggest(
      [
        line(2000, "2026-11-03", "DEP"),
        line(2000, "2026-11-04", "DEP"),
        line(2000, "2026-11-05", "DEP"),
        line(700, "2026-11-05", "DEP"),
      ],
      [old, near, later],
    );
    expect(got.map((s) => [s.items[0]?.item ?? null, s.because])).toEqual([
      [near.item, "nearest"],
      [old.item, "nearest"],
      [null, null],
      [null, null],
    ]);
  });
  it("says only when nothing else could be it, on this page or another", () => {
    const a = item(-5000, "2026-11-01", "Rent");
    const l = line(-5000, "2026-11-02", "X");
    expect(suggest([l], [a])[0]?.because).toBe("only");
    expect(suggest([l], [a], new Map(), new Map([[-5000, 2]]))[0]?.because).toBe("nearest");
  });
  it("offers no void of a payment the bank never had", () => {
    const of = (i: Item, movement: string): Item => ({
      ...i,
      item: `bill_payment:7:${movement}`,
      source: { kind: "bill_payment", id: "7" },
    });
    const pay = of(item(-333, "2026-11-01", "Paid"), "pay");
    const undone = of(item(333, "2026-11-03", "Paid, voided"), "void");
    expect(suggest([line(333, "2026-11-04", "DEPOSIT")], [pay, undone])[0]?.items).toEqual([]);
    // The bank had it and gave it back.
    expect(suggest([line(333, "2026-11-04", "RETURNED")], [undone])[0]?.items).toEqual([undone]);
  });
  it("finds what comes to one deposit, and stays quick with many items", () => {
    const x = item(300, "2026-11-01", "A");
    const y = item(250, "2026-11-01", "B");
    expect(suggest([line(550, "2026-11-03", "DEP")], [x, y, item(10, "2026-11-02", "C")])[0]).toMatchObject({
      because: "together",
      items: [x, y],
    });
    const day = (i: number) => `2026-11-${String((i % 28) + 1).padStart(2, "0")}`;
    const same = Array.from({ length: 50_000 }, (_, i) => item(100, day(i), `Deposit ${i}`));
    const apart = Array.from({ length: 50_000 }, (_, i) => item(1000 + i, day(i), `Deposit ${i}`));
    const lines = Array.from({ length: 200 }, (_, i) => line(i % 2 ? 100 : 7, day(i), `DEP ${i}`));
    const at = performance.now();
    suggest(lines, [...same, ...apart]);
    expect(performance.now() - at).toBeLessThan(3000);
  });
});
