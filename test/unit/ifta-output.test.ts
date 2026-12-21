import { describe, expect, it } from "vitest";
import { dueDay } from "../../src/ifta/due.js";
import { csv } from "../../src/ifta/output.js";

describe("IFTA CSV cells", () => {
  it("defuses anything a spreadsheet would run as a formula", () => {
    expect(csv([["=1+1", "+A1", "@SUM(A1)", "-1+cmd|' /C calc'!A0", '-2-HYPERLINK("x")']])).toBe(
      `'=1+1,'+A1,'@SUM(A1),'-1+cmd|' /C calc'!A0,"'-2-HYPERLINK(""x"")"\r\n`,
    );
  });

  it("leaves numbers alone", () => {
    expect(csv([[-12, "-12.5", "42", 0.27]])).toBe("-12,-12.5,42,0.27\r\n");
  });
});

describe("IFTA due date", () => {
  it("moves a weekend due date to the Monday", () => {
    expect(dueDay({ year: 2026, quarter: 4 })).toBe("2027-02-01"); // Jan 31 2027 is a Sunday
    expect(dueDay({ year: 2026, quarter: 1 })).toBe("2026-04-30"); // a Thursday
    expect(dueDay({ year: 2025, quarter: 2 })).toBe("2025-07-31");
    expect(dueDay({ year: 2027, quarter: 1 })).toBe("2027-04-30");
    expect(dueDay({ year: 2026, quarter: 3 })).toBe("2026-11-02"); // Oct 31 2026 is a Saturday
  });
});
