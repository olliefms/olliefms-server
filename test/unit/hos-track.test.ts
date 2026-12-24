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
  }).map((c) => `${c.kind} ${c.from / MIN}-${c.to / MIN} ${c.steps}`);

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
    ).toEqual(["moving 0-2 2", "still 2-7 1", "still 7-12 1"]);
  });

  it("does not take the GPS wandering for driving", () => {
    expect(chunks([{ min: 0 }, { min: 0.5, miles: 0.05 }, { min: 1 }])).toEqual(["still 0-1 2"]);
    expect(chunks([{ min: 0 }, { min: 0.5, miles: 0.1 }])).toEqual(["moving 0-0.5 1"]);
    expect(
      chunks([
        { min: 0, accuracy: 300 },
        { min: 0.5, miles: 0.1 },
      ]),
    ).toEqual(["still 0-0.5 1"]);
  });

  it("says nothing of a long silence, unless the odometer does", () => {
    expect(chunks([{ min: 0 }, { min: 30 }, { min: 90 }, { min: 150, miles: 40 }])).toEqual([
      "still 0-30 1",
      "silent 30-90 1",
      "silent 90-150 1",
    ]);
    expect(
      chunks([
        { min: 0, odometer: 5000 },
        { min: 600, odometer: 5000.1 },
      ]),
    ).toEqual(["still 0-600 1"]);
    expect(
      chunks([
        { min: 0, odometer: 5000 },
        { min: 600, odometer: 5012 },
      ]),
    ).toEqual(["silent 0-600 1"]);
  });

  it("passes over two positions of one moment", () => {
    expect(chunks([{ min: 0 }, { min: 0, miles: 0.01 }, { min: 5 }])).toEqual(["still 0-5 1"]);
  });
});
