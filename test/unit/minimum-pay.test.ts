import { describe, expect, it } from "vitest";
import { creditsFor, minimumFor, type PaidTrip } from "../../src/minimumPay/amounts.js";

// Minimum pay worked out without a database (docs/design/minimum-pay.md).

const week = { first: "2026-12-06", last: "2026-12-12" };
const always = { hiredOn: null, terminatedOn: null };
const g = { value: 1200, per: "week", daysPerWeek: 5, whenMissed: "reduce" } as const;

describe("what a period guarantees", () => {
  it("is the week's, times the weeks of the period", () => {
    expect(minimumFor(g, week, always, 0)).toEqual({ minimum: 1200, daysToWork: 5 });
    expect(minimumFor(g, { first: "2026-12-06", last: "2026-12-19" }, always, 0).minimum).toBe(2400);
    // A half month of 15 days is 15/7 of a week; per period it is the amount itself.
    const half = { first: "2026-12-01", last: "2026-12-15" };
    expect(minimumFor(g, half, always, 0).minimum).toBeCloseTo((1200 * 15) / 7);
    expect(minimumFor({ ...g, per: "period" }, half, always, 0).minimum).toBe(1200);
  });
  it("goes down by the days missed, or is lost", () => {
    expect(minimumFor(g, week, always, 1).minimum).toBeCloseTo(960);
    expect(minimumFor(g, week, always, 0.5).minimum).toBeCloseTo(1080);
    expect(minimumFor(g, week, always, 7).minimum).toBe(0);
    expect(minimumFor({ ...g, whenMissed: "lose" }, week, always, 0.5).minimum).toBe(0);
    expect(minimumFor({ ...g, whenMissed: "lose" }, week, always, 0).minimum).toBe(1200);
  });
  it("is for the days the driver was employed", () => {
    const hired = { hiredOn: "2026-12-10", terminatedOn: null };
    expect(minimumFor(g, week, hired, 0).minimum).toBeCloseTo((1200 * 3) / 7);
    expect(minimumFor(g, week, { hiredOn: null, terminatedOn: "2026-12-01" }, 0)).toEqual({
      minimum: 0,
      daysToWork: 0,
    });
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
  it("gives back the part of it driven then, and that part no longer counts now", () => {
    // Four of eight days in the week made up.
    const r = creditsFor([made], [trip("2026-12-09", "2026-12-16", 200_000)]);
    expect(r.credits).toMatchObject([{ settlementId: "a", cents: 100_000 }]);
    expect(r.used.get("t")).toBeCloseTo(0.5);
  });
  it("gives back no more than was made up", () => {
    const r = creditsFor([made], [trip("2026-12-07", "2026-12-08", 300_000)]);
    expect(r.credits[0]?.cents).toBe(120_000);
    expect(r.used.get("t")).toBeCloseTo(0.4);
  });
  it("never takes more than the trip pays", () => {
    const r = creditsFor([made], [trip("2026-12-07", "2026-12-08", 50_000, 90_000)]);
    expect(r.credits[0]?.cents).toBe(50_000);
    expect(r.used.get("t")).toBeCloseTo(1);
  });
  it("leaves a trip driven afterwards alone", () => {
    expect(creditsFor([made], [trip("2026-12-13", "2026-12-14", 90_000)]).credits).toEqual([]);
  });
});
