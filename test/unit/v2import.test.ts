import { describe, expect, it } from "vitest";
import { addressAt, parseAddress } from "../../src/v2import/address.js";
import { parseCustomerMap } from "../../src/v2import/cli.js";
import { derivedId, documentType, rateItemType } from "../../src/v2import/plan.js";
import { day, jsonList, when } from "../../src/v2import/read.js";

describe("a one-line address", () => {
  const cases: Array<[string, [string, string | null, string, string, string | null, string] | null]> = [
    ["1200 Main St, Dallas, TX 75201", ["1200 Main St", null, "Dallas", "TX", "75201", "US"]],
    [
      "1200 Main St, Suite 4, Dallas TX 75201-1234, USA",
      ["1200 Main St", "Suite 4", "Dallas", "TX", "75201-1234", "US"],
    ],
    [
      "1200, Main Street, Dallas, Dallas County, Texas, 75201, United States",
      ["1200 Main Street", null, "Dallas", "TX", "75201", "US"],
    ],
    [
      "55 Rue Principale, Gatineau, Québec J8X 1A1, Canada",
      ["55 Rue Principale", null, "Gatineau", "QC", "J8X 1A1", "CA"],
    ],
    ["Dallas, TX", null],
    ["the old barn past the bridge", null],
    ["", null],
  ];
  it.each(cases)("%s", (text, want) => {
    const got = parseAddress(text);
    expect(got && [got.line1, got.line2, got.city, got.state, got.postalCode, got.country]).toEqual(want);
  });
  it("falls back to the town at the coordinates, never to a guess from the words", () => {
    expect(addressAt("Dock 9, Commerce City", 39.74, -104.99)).toMatchObject({ state: "CO" });
    expect(addressAt("Dock 9", null, null)).toBeNull();
  });
});

describe("words to kinds", () => {
  it("rates", () => {
    const of = ["Line Haul", "FSC", "Detention 2h", "TONU fee", "Tarping", "Misc", null].map(rateItemType);
    expect(of).toEqual(["linehaul", "fuel_surcharge", "detention", "tonu", "accessorial", "other", "other"]);
  });
  it("documents: v2's own tag first, then other tags, then the file name", () => {
    expect(documentType("scan.pdf", ["doctype:bol", "pod"])).toBe("bol");
    expect(documentType("rate_con.pdf", ["pod"])).toBe("pod");
    expect(documentType("rate_con-1.pdf", [])).toBe("rate_confirmation");
    expect(documentType(null, [])).toBe("other");
  });
});

it("gives a record the same id every time, in order of when v2 made it", () => {
  const early = derivedId("n", "load", "a", new Date("2025-01-01T00:00:00Z"));
  expect(early).toBe(derivedId("n", "load", "a", new Date("2025-01-01T00:00:00Z")));
  expect(early).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(early < derivedId("n", "load", "a", new Date("2025-01-02T00:00:00Z"))).toBe(true);
  expect(early).not.toBe(derivedId("other tenant", "load", "a", new Date("2025-01-01T00:00:00Z")));
});

it("reads v2's times, days and lists, and nothing out of nonsense", () => {
  expect(when("2026-09-01T12:00:00+00:00")?.toISOString()).toBe("2026-09-01T12:00:00.000Z");
  expect(when("soon")).toBeNull();
  expect(day("2026-09-01")).toBe("2026-09-01");
  expect(day("2026-02-31")).toBeNull();
  expect(jsonList("[1,2]")).toEqual([1, 2]);
  expect(jsonList("not json")).toEqual([]);
});

describe("the customer map", () => {
  it("reads names with commas and quotes, whatever their case", () => {
    const map = parseCustomerMap('\uFEFF"ACME  Brokerage, Inc.",Acme\r\n\r\n"Bob ""B"" Co",Bob');
    expect([...map]).toEqual([
      ["acme brokerage, inc.", "Acme"],
      ['bob "b" co', "Bob"],
    ]);
  });
  it("refuses a line it cannot read or a name twice", () => {
    expect(() => parseCustomerMap("just one")).toThrow(/line 1/);
    expect(() => parseCustomerMap("a,b\nA,c")).toThrow(/line 2/);
  });
});
