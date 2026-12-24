import { describe, expect, it } from "vitest";
import { HOUR } from "../../src/hos/rules.js";
import { BEST_MPH, leastTime, type Step, soonest } from "../../src/hos/soonest.js";

// The soonest a truck could be anywhere: never later than what could happen.

const hours = (ms: number) => Math.round((ms / HOUR) * 100) / 100;
const step = (miles: number | null, opens: number | null = null, at: Step["at"] = null): Step => ({
  at,
  miles,
  opens: opens === null ? null : opens * HOUR,
});
const run = (miles: Array<Step>, first: number | null, rests = true, time = 0) =>
  soonest([{ at: null, time: time * HOUR, miles: first }], miles, { rests }).map(hours);

describe("the least time to drive", () => {
  it("rests ten hours for each eleven driven, and half an hour after eight", () => {
    expect([0, 8, 8.5, 11, 11.5, 22, 22.5, 33].map((h) => hours(leastTime(h * HOUR, true)))).toEqual([
      0, 8, 9, 11.5, 21.5, 32, 42.5, 53,
    ]);
    expect(hours(leastTime(30 * HOUR, false))).toBe(30);
  });
});

describe("the soonest arrivals", () => {
  it("counts from where the truck was, and from each appointment", () => {
    expect(run([step(null), step(BEST_MPH * 4)], BEST_MPH * 2)).toEqual([2, 6]);
    expect(run([step(null, 10), step(BEST_MPH * 4)], BEST_MPH * 2)).toEqual([2, 14]);
    // The wait for the first is a rest: only what is driven after it counts.
    expect(run([step(null, 20), step(BEST_MPH * 8)], BEST_MPH * 8)).toEqual([8, 28]);
    // The same drive with no wait takes one.
    expect(run([step(null), step(BEST_MPH * 8)], BEST_MPH * 8)).toEqual([8, 26]);
    // An older place counts from its own time.
    expect(run([step(null)], BEST_MPH * 2, true, -5)).toEqual([-3]);
  });

  it("takes the straight line where no road is known, and nothing where a place is not", () => {
    const a = { lat: 32.78, lng: -96.8 };
    const b = { lat: 35.15, lng: -90.05 };
    const time = 0;
    const direct = soonest([{ at: a, time, miles: null }], [step(null, null, b)], { rests: true })[0];
    expect(hours(direct as number)).toBeGreaterThan(5.4);
    expect(hours(direct as number)).toBeLessThan(5.8);
    // Through a stop nobody has placed.
    const through = soonest([{ at: a, time, miles: null }], [step(null), step(null, null, b)], {
      rests: true,
    });
    expect(through).toEqual([0, direct]);
    const near = soonest([{ at: a, time, miles: null, offBy: 1000 }], [step(null, null, b)], {
      rests: true,
    });
    expect(near).toEqual([0]);
  });

  it("says nothing with nothing known", () => {
    expect(soonest([], [step(100), step(100)], { rests: true })).toEqual([-Infinity, -Infinity]);
  });
});
