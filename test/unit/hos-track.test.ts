import { describe, expect, it } from "vitest";
import { chunksFrom } from "../../src/hos/track.js";

const MIN = 60_000;
type P = { min: number; miles?: number; accuracy?: number; odometer?: number };
// Miles north of 35 degrees.
const chunks = (points: P[]) =>
  chunksFrom({
    at: points.map((p) => p.min * MIN),
    lat: points.map((p) => 35 + (p.miles ?? 0) / 69.17),
    lng: points.map(() => -100),
    accuracy: points.map((p) => p.accuracy ?? null),
    odometer: points.map((p) => p.odometer ?? null),
  }).map((c) => `${c.kind} ${c.from / MIN}-${c.to / MIN}`);

describe("what positions say of a truck", () => {
  it("tells driving from standing", () => {
    expect(
      chunks([
        { min: 0 },
        { min: 1, miles: 1 },
        { min: 2, miles: 2 },
        { min: 7, miles: 2.01 },
        { min: 12, miles: 2 },
      ]),
    ).toEqual(["moving 0-2", "still 2-12"]);
  });

  it("does not take the GPS wandering for driving", () => {
    expect(chunks([{ min: 0 }, { min: 0.5, miles: 0.05 }, { min: 1 }])).toEqual(["still 0-1"]);
    expect(chunks([{ min: 0 }, { min: 0.5, miles: 0.1 }])).toEqual(["moving 0-0.5"]);
    expect(
      chunks([
        { min: 0, accuracy: 300 },
        { min: 0.5, miles: 0.1 },
      ]),
    ).toEqual(["still 0-0.5"]);
  });

  it("passes over a lone position that jumps away and back", () => {
    // Miles off with a rough fix, or faster than any truck.
    for (const stray of [
      { min: 10, miles: 2, accuracy: 900 },
      { min: 10, miles: 40, accuracy: 10 },
    ]) {
      expect(chunks([{ min: 0 }, { min: 5 }, stray, { min: 15 }, { min: 20 }])).toEqual(["still 0-20"]);
    }
    // A trip round the block is one, however short.
    expect(
      chunks([{ min: 0 }, { min: 5 }, { min: 10, miles: 2, accuracy: 10 }, { min: 15 }, { min: 20 }]),
    ).toEqual(["still 0-5", "moving 5-15", "still 15-20"]);
  });

  it("does not call a silence parked when something shows the truck was away", () => {
    const gone = (points: P[]) =>
      chunksFrom({
        at: points.map((p) => p.min * MIN),
        lat: points.map((p) => 35 + (p.miles ?? 0) / 69.17),
        lng: points.map(() => -100),
        accuracy: points.map((p) => p.accuracy ?? null),
        odometer: points.map((p) => p.odometer ?? null),
      }).find((c) => c.kind === "silent")?.miles;
    const back = { min: 660 };
    expect(gone([{ min: 0 }, { min: 30 }, back])).toBeUndefined();
    // Fixes too rough to stand on, or one alone, but far down the road.
    expect(
      gone([{ min: 0 }, { min: 30, accuracy: 600, miles: 0 }, { min: 300, miles: 200, accuracy: 600 }, back]),
    ).toBe(3);
    expect(gone([{ min: 0 }, { min: 300, miles: 200, accuracy: 150 }, back])).toBe(3);
    // Rough and near, or farther than it could have gone, says nothing.
    expect(gone([{ min: 0 }, { min: 300, miles: 2, accuracy: 900 }, back])).toBeUndefined();
    expect(gone([{ min: 0 }, { min: 300, miles: 2000, accuracy: 150 }, back])).toBeUndefined();
    // The odometer told by another device in the same place.
    const odo = (after: number) => [
      { min: 0, odometer: 1000 },
      { min: 5 },
      back,
      { min: 665, odometer: after },
    ];
    expect(gone(odo(1500))).toBe(500);
    expect(gone(odo(1000.1))).toBeUndefined();
    // Read before it drove there: nothing about the silence.
    expect(
      gone([{ min: 0, miles: 50, odometer: 1000 }, { min: 30 }, back, { min: 665, odometer: 1050 }]),
    ).toBeUndefined();
  });

  it("bridges what it left out, when a parked tablet sends one every 30 minutes", () => {
    for (const accuracy of [300, 900]) {
      const night = [{ min: 0 }, { min: 30 }, { min: 60, miles: 2, accuracy }, { min: 90 }, { min: 120 }];
      expect(chunks(night)).toEqual(["still 0-120"]);
      // Not when it was heard from somewhere else after.
      if (accuracy > 500) {
        expect(chunks([...night.slice(0, 3), { min: 90, miles: 1 }])).toContain("silent 30-90");
      }
    }
  });

  it("believes an odometer that turned, though the truck is back where it was", () => {
    expect(
      chunks([
        { min: 0, odometer: 1000 },
        { min: 30, odometer: 1020 },
        { min: 60, odometer: 1020 },
      ]),
    ).toEqual(["moving 0-30", "still 30-60"]);
    expect(
      chunks([
        { min: 0, odometer: 1000 },
        { min: 30, odometer: 1006, miles: 6, accuracy: 120 },
        { min: 60, odometer: 1012 },
      ]),
    ).toEqual(["moving 0-60"]);
  });

  it("keeps a slow crawl apart from the night before it", () => {
    const crawl = [1, 2, 3, 4].map((n) => ({ min: 600 + n, miles: n * 0.04 }));
    expect(chunks([{ min: 0 }, { min: 30 }, { min: 600, odometer: 1 }, ...crawl])[0]).toBe("still 0-30");
    expect(
      chunks([{ min: 0 }, { min: 30 }, { min: 60 }, ...crawl.map((c) => ({ ...c, min: c.min - 540 }))]),
    ).toEqual(["still 0-61", "still 61-62", "still 62-63", "still 63-64"]);
  });

  it("says nothing of a long silence, unless the odometer does", () => {
    expect(chunks([{ min: 0 }, { min: 30 }, { min: 90 }, { min: 150, miles: 40 }])).toEqual([
      "still 0-30",
      "silent 30-90",
      "silent 90-150",
    ]);
    expect(
      chunks([
        { min: 0, odometer: 5000 },
        { min: 600, odometer: 5000.1 },
      ]),
    ).toEqual(["still 0-600"]);
    expect(
      chunks([
        { min: 0, odometer: 5000 },
        { min: 600, odometer: 5012 },
      ]),
    ).toEqual(["silent 0-600"]);
  });

  it("passes over two positions of one moment", () => {
    expect(chunks([{ min: 0 }, { min: 0, miles: 0.01 }, { min: 5 }])).toEqual(["still 0-5"]);
  });
});
