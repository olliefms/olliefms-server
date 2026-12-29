import { describe, expect, it } from "vitest";
import { daysIn, piecesOf } from "../../src/performance/store.js";
import { figuresFor } from "../../src/policy/performance.js";

describe("the parts of a span of days", () => {
  it("counts back from the last day, so only the first is short", () => {
    expect(piecesOf({ from: "2026-12-01", to: "2026-12-16" }, 7)).toEqual([
      { from: "2026-12-01", to: "2026-12-02" },
      { from: "2026-12-03", to: "2026-12-09" },
      { from: "2026-12-10", to: "2026-12-16" },
    ]);
    expect(piecesOf({ from: "2026-12-01", to: "2026-12-01" }, 30)).toEqual([
      { from: "2026-12-01", to: "2026-12-01" },
    ]);
  });
  it("counts both ends, across a change of the clocks", () => {
    expect(daysIn("2026-10-31", "2026-11-02")).toBe(3);
  });
});

describe("whose figures they are", () => {
  const figures = (scopes: string[], off = new Map()) =>
    figuresFor({ scopes } as unknown as Parameters<typeof figuresFor>[0], off);
  const none = { work: false, trucks: false, revenue: false, spending: false };
  it("asks for each group what its records ask", () => {
    expect(figures(["trips:read", "stops:read"])).toEqual({ ...none, work: true });
    expect(figures(["trips:read"])).toEqual(none);
    expect(figures(["trips:read", "stops:read", "assets:read"])).toEqual({
      ...none,
      work: true,
      trucks: true,
    });
    expect(figures(["loads:read"])).toEqual(none);
    expect(figures(["loads:read", "rates:read"])).toEqual({ ...none, revenue: true });
    expect(figures(["expenses:read"])).toEqual({ ...none, spending: true });
    expect(figures(["expenses:read"], new Map([["expenses", new Date()]]))).toEqual(none);
  });
  it("gives somebody with only their own records nothing", () => {
    expect(
      figures(["trips:read:self", "stops:read:self", "loads:read:self", "rates:read", "expenses:read:self"]),
    ).toEqual(none);
  });
});
