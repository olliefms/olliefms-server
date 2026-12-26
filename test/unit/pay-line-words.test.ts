import { describe, expect, it } from "vitest";
import type { DriverPayView } from "../../src/policy/trips.js";
import { basisOf } from "../../src/settlements/compute.js";

const percents = (revenue: number, fuel: number | null, other: number | null) => ({
  revenuePercent: { value: revenue },
  fuelSurchargePercent: { value: fuel },
  accessorialPercent: { value: other },
});
const pay = (over: Record<string, unknown>) =>
  ({
    method: "per_mile",
    wagePercent: null,
    rates: percents(27.5, 27.5, null),
    loaded: { miles: 437, amount: 200 },
    deadhead: { miles: 23, amount: 10 },
    hourly: { hours: null },
    ...over,
  }) as unknown as DriverPayView;

describe("what a trip's line says it pays", () => {
  it.each([
    [{}, "Mileage (23 Empty, 437 Loaded)"],
    [{ deadhead: { miles: 0, amount: 0 } }, "Mileage (437 Loaded)"],
    [{ wagePercent: 80 }, "Mileage (23 Empty, 437 Loaded), 80% rates"],
    [{ loaded: { miles: 437, amount: 0 } }, "Mileage (23 Empty)"],
    [{ loaded: { miles: null, amount: null }, deadhead: { miles: null, amount: null } }, "Mileage"],
    [{ method: "percent" }, "27.5% of Revenue"],
    [{ method: "percent", rates: percents(25, 100, null) }, "Percent of Revenue"],
    [{ method: "hourly", hourly: { hours: 10.5 } }, "10.5 Hours"],
    [{ method: "hourly" }, "Hourly"],
    [{ method: "flat" }, "Flat Rate"],
  ])("%j", (over, words) => {
    expect(basisOf(pay(over))).toBe(words);
  });
});
