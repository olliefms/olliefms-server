import { describe, expect, it } from "vitest";
import { coveredDays, creditsFor, minimumFor, type PaidTrip } from "../../src/minimumPay/amounts.js";

// Minimum pay worked out without a database (docs/design/minimum-pay.md).

const week = { first: "2026-12-06", last: "2026-12-12" };
const always = { hiredOn: null, terminatedOn: null };
const g = { value: 1200, per: "week", daysPerWeek: 5, whenMissed: "reduce" } as const;

describe("what a period guarantees", () => {
  it("is the week's, times the weeks of the period", () => {
    expect(minimumFor(g, week, week, 0)).toEqual({ minimum: 1200, daysToWork: 5 });
    expect(
      minimumFor(
        g,
        { first: "2026-12-06", last: "2026-12-19" },
        { first: "2026-12-06", last: "2026-12-19" },
        0,
      ).minimum,
    ).toBe(2400);
    // A half month of 15 days is 15/7 of a week; per period it is the amount itself.
    const half = { first: "2026-12-01", last: "2026-12-15" };
    expect(minimumFor(g, half, half, 0).minimum).toBeCloseTo((1200 * 15) / 7);
    expect(minimumFor({ ...g, per: "period" }, half, half, 0).minimum).toBe(1200);
  });
  it("goes down by the days missed, or is lost", () => {
    expect(minimumFor(g, week, week, 1).minimum).toBeCloseTo(960);
    expect(minimumFor(g, week, week, 0.5).minimum).toBeCloseTo(1080);
    expect(minimumFor(g, week, week, 7).minimum).toBe(0);
    expect(minimumFor({ ...g, whenMissed: "lose" }, week, week, 0.5).minimum).toBe(0);
    expect(minimumFor({ ...g, whenMissed: "lose" }, week, week, 0).minimum).toBe(1200);
  });
  it("is for the days employed and on no earlier statement", () => {
    const hired = coveredDays(week, { ...always, hiredOn: "2026-12-10" }, null);
    expect(hired).toEqual({ first: "2026-12-10", last: "2026-12-12" });
    expect(minimumFor(g, week, hired, 0).minimum).toBeCloseTo((1200 * 3) / 7);
    expect(coveredDays(week, always, "2026-12-08")).toEqual({ first: "2026-12-09", last: "2026-12-12" });
    expect(coveredDays(week, always, null)).toEqual(week);
    expect(coveredDays(week, { ...always, terminatedOn: "2026-12-01" }, null)).toBeNull();
    expect(minimumFor(g, week, null, 0)).toEqual({ minimum: 0, daysToWork: 0 });
  });
});

describe("a trip paid after its period was made up", () => {
  const made = { settlementId: "a", number: "ST-1", ...week, left: 120_000 };
  const trip = (first: string, last: string, pay: number, worth = pay): PaidTrip => ({
    tripId: "t",
    first,
    last,
    pay,
    worth: () => worth,
  });
  it("gives back the part of it driven then", () => {
    // Four of eight days in the week made up.
    const r = creditsFor([made], [trip("2026-12-09", "2026-12-16", 200_000)]);
    expect(r).toMatchObject([{ settlementId: "a", cents: 100_000 }]);
  });
  it("gives back no more than was made up", () => {
    const r = creditsFor([made], [trip("2026-12-07", "2026-12-08", 300_000)]);
    expect(r[0]?.cents).toBe(120_000);
  });
  it("never takes more than the trip pays", () => {
    const r = creditsFor([made], [trip("2026-12-07", "2026-12-08", 50_000, 90_000)]);
    expect(r[0]?.cents).toBe(50_000);
  });
  it("leaves a trip driven afterwards alone", () => {
    expect(creditsFor([made], [trip("2026-12-13", "2026-12-14", 90_000)])).toEqual([]);
  });
});
