import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { csvLine } from "../../src/export/csv.js";

const read = (ACCOUNT_URL: string | undefined) =>
  loadConfig({
    DATABASE_URL: "postgres://u:p@h/db",
    AUTH_SECRET: "x".repeat(32),
    PUBLIC_BASE_URL: "https://fleet.example.com",
    RP_ID: "fleet.example.com",
    ACCOUNT_URL,
  }).accountUrl;

describe("ACCOUNT_URL", () => {
  it("is off when unset or empty, and kept as written", () => {
    expect(read(undefined)).toBeNull();
    expect(read("")).toBeNull();
    for (const url of [
      "https://billing.example.com",
      "https://billing.example.com/{tenant}?from=app",
      "https://{tenant}.billing.example.com/",
      "http://localhost:4000/{tenant}",
    ])
      expect(read(url)).toBe(url);
  });

  it.each([
    "http://billing.example.com",
    "https://user:pw@billing.example.com",
    "https://{tenant}/billing",
    "https://{tenant}.com",
    "https://billing-{tenant}.example.com",
    "https://billing.example.com/{company}",
    "https://billing.example.com:{tenant}/",
    "javascript:alert(1)",
    "billing",
  ])("refuses %s", (url) => {
    expect(() => read(url)).toThrow(/ACCOUNT_URL/);
  });
});

describe("a line of an exported spreadsheet", () => {
  it("quotes what needs it, and never lets a cell run as a formula", () => {
    expect(csvLine(["a", null, 1, "b,c", 'd"e', "f\ng"])).toBe('a,,1,"b,c","d""e","f\ng"\r\n');
    expect(csvLine(["=1+1", "+cmd|x", "-1+x()", "@SUM(1)", "\tx"])).toBe(
      "'=1+1,'+cmd|x,'-1+x(),'@SUM(1),'\tx\r\n",
    );
    expect(csvLine(["-12.50", "+1 (555) 010-0100"])).toBe("-12.50,+1 (555) 010-0100\r\n");
  });
});
