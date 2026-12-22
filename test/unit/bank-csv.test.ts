import { describe, expect, it } from "vitest";
import {
  BankCsvError,
  fingerprints,
  parseCents,
  parseCsv,
  parseDay,
  readStatement,
} from "../../src/accounting/bankCsv.js";

describe("a bank's CSV", () => {
  it("reads quoted cells, line breaks in them and other separators", () => {
    expect(parseCsv('\uFEFFa,"b, ""c""\nd",e\r\n1,2,3')).toEqual([
      ["a", 'b, "c"\nd', "e"],
      ["1", "2", "3"],
    ]);
    expect(parseCsv("a;b;c\n1;2;3")).toEqual([
      ["a", "b", "c"],
      ["1", "2", "3"],
    ]);
  });

  it("reads the ways a day is written", () => {
    for (const [text, order, day] of [
      ["12/03/2026", undefined, "2026-12-03"],
      ["12/3/26", "mdy", "2026-12-03"],
      ["03/12/2026", "dmy", "2026-12-03"],
      ["2026-12-03", undefined, "2026-12-03"],
      ["2026-12-03T10:11:12Z", undefined, "2026-12-03"],
      ["12/03/2026 10:11 AM", undefined, "2026-12-03"],
      ["20261203", undefined, "2026-12-03"],
      ["Dec 3, 2026", undefined, "2026-12-03"],
      ["3-Dec-26", undefined, "2026-12-03"],
      ["13/03/2026", undefined, null],
      ["02/30/2026", undefined, null],
      ["Total", undefined, null],
    ] as const) {
      expect(parseDay(text, order), text).toBe(day);
    }
  });

  it("reads the ways an amount is written", () => {
    for (const [text, n] of [
      ["$1,234.50", 123450],
      ["-12", -1200],
      ["(12.00)", -1200],
      ["-$12.00", -1200],
      ["12.00-", -1200],
      ["12.00 DR", -1200],
      ["12.00 CR", 1200],
      ["(-12.00)", -1200],
      ["-12.00 DR", -1200],
      ["1,234,567.8", 123456780],
      ["410,20", 41020],
      ["-1.234,50", -123450],
      ["1,23,4", null],
      ["+.50", 50],
      ["0.00", 0],
      ["1.234", null],
      ["n/a", null],
      ["", null],
    ] as const) {
      expect(parseCents(text), text).toBe(n);
    }
  });

  it("finds the usual columns by themselves", () => {
    // A summary above the headings, and a total under them.
    expect(
      readStatement(
        'Description,,Summary Amt.\nBeginning balance,,"1,000.00"\n\nDate,Description,Amount,Running Bal.\n' +
          '12/01/2026,Beginning balance,,"1,000.00"\n12/02/2026,"CHECK 1041",-250.00,750.00\n',
      ),
    ).toEqual([
      { postedOn: "2026-12-02", cents: -25000, description: "CHECK 1041", reference: null, bankId: null },
    ]);
    expect(
      readStatement(
        "Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #\n" +
          "CHECK,12/02/2026,CHECK 1041,-250.00,CHECK_PAID,750.00,1041,\n",
      ),
    ).toMatchObject([{ cents: -25000, description: "CHECK 1041", reference: "1041" }]);
    // The day it posted, not the day of the purchase; out and in apart.
    expect(
      readStatement(
        "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit\n" +
          "2026-12-01,2026-12-03,1234,PILOT 55,Gas,410.20,\n2026-12-04,2026-12-04,1234,PAYMENT,,,900.00\n",
      ),
    ).toMatchObject([
      { postedOn: "2026-12-03", cents: -41020 },
      { postedOn: "2026-12-04", cents: 90000 },
    ]);
  });

  it("takes columns by number or name, and turns card charges around", () => {
    expect(
      readStatement('"12/02/2026","-250.00","*","1041","CHECK"\n', {
        columns: { date: 1, amount: 2, reference: 4, description: 5 },
      }),
    ).toMatchObject([{ cents: -25000, reference: "1041", description: "CHECK" }]);
    expect(
      readStatement("When,What,How much\n02/12/2026,Fuel,10.00\n", {
        columns: { date: "when", amount: "How much", description: "What" },
        dates: "dmy",
        flip: true,
      }),
    ).toMatchObject([{ postedOn: "2026-12-02", cents: -1000 }]);
  });

  it("goes by a debit or credit column when the amounts have no sign", () => {
    const read = (text: string, format = {}) => readStatement(text, format).map((l) => l.cents);
    expect(
      read(
        "Account Number,Transaction Description,Transaction Date,Transaction Type,Transaction Amount,Balance\n" +
          "1,PILOT,12/02/26,Debit,410.20,5\n1,PAY,12/03/26,Credit,900.00,6\n",
      ),
    ).toEqual([-41020, 90000]);
    // Signed already, or a type that says something else.
    expect(read("Details,Posting Date,Amount\nDEBIT,12/02/2026,-5.00\nCREDIT,12/03/2026,6.00\n")).toEqual([
      -500, 600,
    ]);
    expect(read("Date,Amount,Type\n12/02/2026,5.00,Sale\n12/02/2026,6.00,Debit\n")).toEqual([500, 600]);
    const columns = { date: 1, amount: 2, direction: 3 };
    expect(read("12/02/2026,5.00,DR\n", { columns })).toEqual([-500]);
    expect(() => read("12/02/2026,5.00,?\n", { columns })).toThrow(/debit or credit/);
  });

  it("reads refunds among charges, and leaves pending lines out", () => {
    const read = (text: string) => readStatement(text).map((l) => l.cents);
    expect(
      read(
        "Status,Date,Debit,Credit\nCleared,12/02/2026,5.00,\nCleared,12/02/2026,-2.00,\nPending,12/03/2026,9.00,\n",
      ),
    ).toEqual([-500, 200]);
    expect(read("Date,Withdrawals,Deposits\n12/02/2026,-5.00,\n12/02/2026,,7.00\n")).toEqual([-500, 700]);
  });

  it("says what it can't read", () => {
    const bad = (text: string, format = {}) => {
      try {
        readStatement(text, format);
      } catch (err) {
        expect(err).toBeInstanceOf(BankCsvError);
        return (err as Error).message;
      }
      return null;
    };
    expect(bad("a,b\n1,2\n")).toMatch(/say which columns/);
    expect(bad("Date,Amount\n12/02/2026,ten\n")).toMatch(/Row 2: "ten"/);
    expect(bad("Date,Amount\n31/12/2026,10\n")).toMatch(/Row 2: "31\/12\/2026"/);
    expect(bad('Date,Description,Amount\n12/02/2026,"BOLT,-5.00\n12/03/2026,X,900\n')).toMatch(
      /never closed/,
    );
    expect(bad("Date,Amount\n")).toMatch(/no lines/);
    expect(bad("Date,Amount\n", { columns: { date: "Day", amount: "Amount" } })).toMatch(/Day, Amount/);
    expect(bad("x,y\n", { columns: { date: 1, amount: 2 } })).toMatch(/column 1/);
  });

  it("tells two alike lines apart, the same way each time", () => {
    const line = { postedOn: "2026-12-02", cents: -500, description: "TOLL", reference: null, bankId: null };
    const [a, b, c] = fingerprints([line, { ...line, description: "Toll " }, { ...line, cents: -600 }]);
    expect(new Set([a, b, c]).size).toBe(3);
    expect(fingerprints([line, line])).toEqual([a, b]);
    expect(fingerprints([{ ...line, bankId: "9" }])).toEqual(
      fingerprints([{ ...line, bankId: "9", description: "Changed" }]),
    );
  });
});
