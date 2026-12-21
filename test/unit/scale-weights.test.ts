import { describe, expect, it } from "vitest";
import {
  type AxleGroup,
  bridgeLimit,
  checkWeights,
  type WeightVerdict,
} from "../../src/scaleTickets/weights.js";

const group = (
  kind: AxleGroup["kind"],
  axles: number,
  weightLbs: number,
  spreadFeet: number | null = null,
  gapFeet: number | null = null,
): AxleGroup => ({ kind, axles, axlesFrom: "given", weightLbs, spreadFeet, gapFeet });
const check = (axleGroups: AxleGroup[], grossLbs = axleGroups.reduce((n, g) => n + g.weightLbs, 0)) =>
  checkWeights({ grossLbs, axleGroups });
const five = (steer: number, drive: number, trailer: number) =>
  check([group("steer", 1, steer), group("drive", 2, drive), group("trailer", 2, trailer)]);
const over = (v: WeightVerdict) => v.checks.filter((c) => c.overLbs > 0);

describe("the bridge formula", () => {
  // Values of FHWA's table (Bridge Formula Weights, FHWA-HOP-19-028).
  it.each([
    [2, 3.3, 20_000],
    [2, 4, 34_000],
    [2, 8, 34_000],
    [2, 9, 39_000],
    [2, 10, 40_000],
    [2, 20, 40_000],
    [3, 8, 34_000],
    [3, 8.4, 42_000],
    [3, 9, 42_500],
    [3, 10, 43_500],
    [3, 11, 44_000],
    [3, 32, 60_000],
    [4, 12, 50_000],
    [4, 36, 66_000],
    [4, 57, 80_000],
    [5, 36, 70_500],
    [5, 51, 80_000],
    [6, 20, 66_000],
    [7, 60, 80_000],
  ])("allows %i axles over %d feet %i lb", (axles, feet, limit) => {
    expect(bridgeLimit(axles, feet)).toBe(limit);
  });
});

describe("checkWeights", () => {
  it("passes a legal five-axle truck and says what it could not check", () => {
    const v = five(11_800, 33_900, 33_800);
    expect(v).toMatchObject({ verdict: "within", advice: null, checkSteerRating: false });
    expect(v.notChecked).toEqual(["bridge"]);
    expect(v.checks.map((c) => [c.scope, c.limitLbs])).toEqual([
      ["group", 20_000],
      ["group", 34_000],
      ["group", 34_000],
      ["gross", 80_000],
    ]);
  });

  it("takes the limits themselves as legal, and one pound more as over", () => {
    expect(five(12_000, 34_000, 34_000).verdict).toBe("within");
    expect(over(five(11_000, 34_001, 34_000))).toMatchObject([{ from: 1, to: 1, overLbs: 1 }]);
  });

  it("says which way to slide the tandems, and how far", () => {
    expect(five(11_500, 35_000, 32_000).advice).toEqual({
      action: "slide_tandems_forward",
      minLbs: 1000,
      maxLbs: 2000,
      holes: { fourInch: 4, sixInch: 3 },
    });
    expect(five(11_500, 32_000, 34_300).advice).toMatchObject({
      action: "slide_tandems_back",
      minLbs: 300,
      holes: { fourInch: 2, sixInch: 1 },
    });
  });

  it("gives no number of holes when none fits", () => {
    expect(five(11_500, 34_260, 33_700).advice).toEqual({
      action: "slide_tandems_forward",
      minLbs: 260,
      maxLbs: 300,
      holes: { fourInch: null, sixInch: null },
    });
  });

  it("says to reload when sliding can't do it, and to remove weight over gross", () => {
    expect(five(11_000, 34_500, 33_800).advice).toEqual({ action: "reload" });
    expect(five(20_500, 30_000, 25_000).advice).toEqual({ action: "reload" });
    const heavy = five(12_000, 35_000, 34_000);
    expect(heavy.advice).toEqual({ action: "remove_weight", minLbs: 1000 });
  });

  it("allows a spread axle 40,000 and does not suggest sliding it", () => {
    const spread = (trailer: number, drive = 30_000) =>
      check([group("steer", 1, 11_000), group("drive", 2, drive), group("trailer", 2, trailer, 10.2)]);
    expect(spread(39_000).verdict).toBe("within");
    expect(spread(38_000, 30_900).verdict).toBe("within");
    expect(spread(33_000, 35_000).advice).toEqual({ action: "reload" });
  });

  it("is incomplete without axle weights or a tridem's spread, but over is over", () => {
    expect(check([], 70_000)).toMatchObject({
      verdict: "incomplete",
      notChecked: ["axle_weights", "bridge"],
      advice: null,
    });
    expect(check([], 81_000)).toMatchObject({
      verdict: "over",
      advice: { action: "remove_weight", minLbs: 1000 },
    });
    const tridem = check([group("steer", 1, 11_000), group("drive", 2, 33_000), group("trailer", 3, 36_000)]);
    expect(tridem.verdict).toBe("incomplete");
    expect(tridem.notChecked).toEqual(["group_spread", "bridge"]);
  });

  it("checks the bridge formula between groups when the distances are known", () => {
    // A short truck: five axles over 36 feet are allowed 70,500 rather than 80,000.
    const short = check([
      group("steer", 1, 11_000),
      group("drive", 2, 32_000, 4, 10),
      group("trailer", 2, 32_500, 4, 18),
    ]);
    expect(short.notChecked).toEqual([]);
    expect(short.checks.at(-1)).toMatchObject({ scope: "gross", limitLbs: 70_500, overLbs: 5000 });
    // Two tandems whose outer axles are 36 feet apart or more may carry 34,000 each.
    const long = check([
      group("steer", 1, 11_000),
      group("drive", 2, 34_000, 4, 16),
      group("trailer", 2, 34_000, 4, 28),
    ]);
    expect(long.checks).toContainEqual(
      expect.objectContaining({ scope: "bridge", from: 1, to: 2, limitLbs: 68_000 }),
    );
    expect(long.verdict).toBe("within");
  });

  it("counts the heavier of the gross and the axle groups' sum", () => {
    const v = check(
      [group("steer", 1, 12_400), group("drive", 2, 34_000), group("trailer", 2, 34_000)],
      79_900,
    );
    expect(v).toMatchObject({ verdict: "over", advice: { action: "remove_weight", minLbs: 400 } });
  });

  it("says when a heavy group's axles are only assumed", () => {
    const assumed = (weightLbs: number) =>
      check([
        group("steer", 1, 11_000),
        group("drive", 2, 30_000),
        { ...group("trailer", 2, weightLbs), axlesFrom: "assumed" },
      ]).notChecked;
    expect(assumed(23_000)).toEqual(["axle_count", "bridge"]);
    expect(assumed(20_000)).toEqual(["bridge"]);
  });

  it("does not slide the tandems into a bridge the shorter truck breaks", () => {
    // Drive and trailer tandems exactly 36 feet apart overall: any slide forward loses the 68,000 lb exception.
    const v = check([
      group("steer", 1, 11_000),
      group("drive", 2, 35_000, 4, 16),
      group("trailer", 2, 33_000, 4, 28),
    ]);
    expect(v.advice).toEqual({ action: "reload" });
    const roomy = check([
      group("steer", 1, 11_000),
      group("drive", 2, 35_000, 4, 16),
      group("trailer", 2, 33_000, 4, 34),
    ]);
    expect(roomy.advice).toMatchObject({ action: "slide_tandems_forward", minLbs: 1000, maxLbs: 1000 });
  });

  it("slides forward when the steer and drive axles together are over too", () => {
    const v = check([
      group("steer", 1, 12_000),
      group("drive", 2, 35_000, 4, 10),
      group("trailer", 2, 31_000, 4, 34),
    ]);
    expect(over(v).map((c) => c.scope)).toEqual(["group", "bridge"]);
    expect(v.advice).toMatchObject({ action: "slide_tandems_forward", minLbs: expect.any(Number) });
    const lbs = (v.advice as { minLbs: number }).minLbs;
    const after = check([
      group("steer", 1, 12_000),
      group("drive", 2, 35_000 - lbs, 4, 10),
      group("trailer", 2, 31_000 + lbs, 4, 34 - lbs / 750),
    ]);
    expect(after.verdict).toBe("within");
  });

  it("takes off enough for the axle distances when over both limits", () => {
    const v = check([
      group("steer", 1, 12_000),
      group("drive", 2, 34_000, 4, 10),
      group("trailer", 2, 34_500, 4, 27),
    ]);
    expect(v.advice).toEqual({ action: "remove_weight", minLbs: 4500 });
  });

  it("finds the holes that clear a slide back", () => {
    const v = check([
      group("steer", 1, 11_026),
      group("drive", 2, 33_294, 8, 22),
      group("trailer", 2, 31_443, 4, 22),
    ]);
    expect(v.advice).toMatchObject({ action: "slide_tandems_back", holes: { sixInch: 1 } });
  });

  it("slides back to lengthen a truck too short for its gross", () => {
    const v = check([
      group("steer", 1, 12_000),
      group("drive", 2, 32_000, 4, 14),
      group("trailer", 2, 33_800, 4, 27.4),
    ]);
    expect(over(v).length).toBeGreaterThan(0);
    expect(v.advice).toMatchObject({ action: "slide_tandems_back" });
  });

  it("flags a steer axle over 12,000 lb without calling it illegal", () => {
    expect(five(12_600, 33_000, 33_000)).toMatchObject({ verdict: "within", checkSteerRating: true });
  });
});
