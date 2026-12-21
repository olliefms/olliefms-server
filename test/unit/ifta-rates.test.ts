import { describe, expect, it } from "vitest";
import { parseRatesCsv, RatesCsvError } from "../../src/ifta/rates.js";

describe("parseRatesCsv", () => {
  it("reads rates, any column order, surcharge optional", () => {
    const rows = parseRatesCsv(
      "\uFEFFJurisdiction,quarter,fuel_type,rate,surcharge\r\n# a comment\nky,2026-q4,Diesel,0.2460,0.1050\nTN,2026-Q4,gasoline,0.27,\n",
    );
    expect(rows).toEqual([
      { quarter: "2026-Q4", jurisdiction: "KY", fuelType: "diesel", rate: 0.246, surcharge: 0.105 },
      { quarter: "2026-Q4", jurisdiction: "TN", fuelType: "gasoline", rate: 0.27, surcharge: 0 },
    ]);
  });

  it("refuses bad lines, naming the line", () => {
    const head = "quarter,jurisdiction,fuel_type,rate\n";
    expect(() => parseRatesCsv(`${head}2026-Q5,TN,diesel,0.27`)).toThrow(/line 2: quarter/);
    expect(() => parseRatesCsv(`${head}2026-Q4,DC,diesel,0.27`)).toThrow(/not an IFTA member/);
    expect(() => parseRatesCsv(`${head}2026-Q4,TN,def,0.27`)).toThrow(/fuel_type/);
    expect(() => parseRatesCsv(`${head}2026-Q4,TN,diesel,-1`)).toThrow(/rate/);
    expect(() => parseRatesCsv(`${head}2026-Q4,TN,diesel,0.27\n2026-Q4,TN,diesel,0.28`)).toThrow(/twice/);
    expect(() => parseRatesCsv("quarter,rate\n")).toThrow(RatesCsvError);
    expect(() => parseRatesCsv("")).toThrow(/empty/);
  });
});
