import { describe, expect, it } from "vitest";
import { guessCategory, readAmount, readDay, readTable } from "../../src/carrierStatements/read.js";

describe("reading a carrier's statement", () => {
  it("reads amounts as statements print them", () => {
    const read = Object.fromEntries(
      ["$1,234.50", "(75.00)", "75.00-", "-75", "12.00 CR", "70%", "", "n/a"].map((t) => [t, readAmount(t)]),
    );
    expect(read).toEqual({
      "$1,234.50": 1234.5,
      "(75.00)": -75,
      "75.00-": -75,
      "-75": -75,
      "12.00 CR": -12,
      "70%": 70,
      "": null,
      "n/a": null,
    });
  });

  it("reads days as statements print them", () => {
    expect(["12/19/2026", "2/9/26", "2026-12-19", "02/30/2026", "week 5"].map(readDay)).toEqual([
      "2026-12-19",
      "2026-02-09",
      "2026-12-19",
      null,
      null,
    ]);
  });

  it("guesses a category from the words, and says nothing when they don't", () => {
    const cases: Array<[Parameters<typeof guessCategory>[0], string, boolean, string | null]> = [
      ["earning", "Fuel Surcharge", true, "fuel_surcharge"],
      ["earning", "Settlement", true, "linehaul"],
      ["earning", "Safety award", false, null],
      ["deduction", "PrePass tolls", false, "toll"],
      ["deduction", "IFTA fuel tax", false, "fuel_tax"],
      ["deduction", "Bobtail insurance", false, "insurance"],
      ["deduction", "Comdata cash advance", false, "advance"],
      ["deduction", "Escrow", false, "escrow"],
      ["deduction", "2290 plates", false, "permit"],
      ["deduction", "Misc", false, null],
    ];
    for (const [kind, words, onLoad, want] of cases) {
      expect(guessCategory(kind, words, onLoad), words).toBe(want);
    }
  });

  it("reads a table copied from a spreadsheet, and names the rows it can't", () => {
    const text = [
      "Date\tFreight Bill\tDescription\tRevenue\t%\tNet",
      "12/14/2026\t2750314\tLinehaul\t$2,000.00\t70%\t1,400.00",
      "12/15/2026\t\tInsurance\t\t\t(75.00)",
      "someday\t\tParking\t\t\t-5",
      "\t\tTotal\t\t\t1,325.00",
      "12/16/2026\t\tNothing\t\t\t",
    ].join("\n");
    const { lines, skipped } = readTable(text, 500);
    expect(lines).toEqual([
      expect.objectContaining({
        description: "Linehaul",
        freightBill: "2750314",
        occurredOn: "2026-12-14",
        gross: 2000,
        percent: 70,
        amount: 1400,
      }),
      expect.objectContaining({ description: "Insurance", freightBill: null, amount: -75 }),
    ]);
    expect(skipped.map((s) => s.row)).toEqual([4, 5, 6]);
  });

  it("takes a total for a total in any column", () => {
    const totals = [
      "Total,,,,1300",
      "Total 9900001,,,,1300",
      "Totals:,3,,,1300",
      "Statement total,,,,1300",
      ",Sub-total,,,1300",
      "3,Total,,,1300",
      "3,Total 101,,,1300",
      ",,Total,,1300",
      ",,,Grand total,1300",
      ",,,Truck 101 total,1300",
    ];
    const lines = [
      "9900001,101,2026-12-22,Linehaul,1300",
      "TOTAL-77,101,2026-12-22,Linehaul,900",
      "9900001,Total,2026-12-22,Linehaul,900",
      "9900002,101,2026-12-22,Totaled trailer claim,-5",
    ];
    const head = "Freight Bill,Truck,Date,Description,Amount";
    const read = readTable([head, ...totals, ...lines].join("\n"), 500);
    expect(read.lines.map((l) => l.amount)).toEqual([1300, 900, 900, -5]);
    expect(read.skipped).toEqual(totals.map((_, i) => ({ row: i + 2, reason: "a total, not a line" })));
  });

  it("reads CSV, with a kind and category of its own", () => {
    const { lines } = readTable('kind,category,description,amount\ndeduction,fuel tax,"Tax, Q3",-12.5', 500);
    expect(lines[0]).toMatchObject({
      kind: "deduction",
      category: "fuel_tax",
      description: "Tax, Q3",
      amount: -12.5,
    });
  });

  it("needs a column for the amount", () => {
    expect(() => readTable("date,description\n1,2", 500)).toThrow();
    expect(() => readTable("", 500)).toThrow();
  });

  it("takes the net, not another amount, and names a percent it can't be", () => {
    expect(readTable("Desc,Load pay\nFreight,900", 10).lines).toMatchObject([{ amount: 900 }]);
    const table = "Load,Desc,Amount,Percent,Net pay\nA100,Freight,1000,70,700\nA101,Freight,1000,700,700";
    expect(readTable(table, 10)).toMatchObject({
      lines: [{ freightBill: "A100", amount: 700, percent: 70 }],
      skipped: [{ row: 3 }],
    });
  });
});
