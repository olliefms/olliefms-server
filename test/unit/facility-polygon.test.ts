import { describe, expect, it } from "vitest";
import { centreOf, metersOutside, openRing, polygonProblem } from "../../src/facilities/polygon.js";
import { judgeStop } from "../../src/positions/geofence.js";

// Metres east and north of a place, as coordinates.
const M = 111_195;
const at = (x: number, y: number, lng = -90) => ({
  lat: 35 + y / M,
  lng: ((lng + x / (M * Math.cos((35 * Math.PI) / 180)) + 540) % 360) - 180,
});
// An L: 1000 m wide and tall, 200 m thick.
const L = [at(0, 0), at(1000, 0), at(1000, 200), at(200, 200), at(200, 1000), at(0, 1000)];

describe("a polygon geofence", () => {
  it("is outside in the crook of an L that a circle would take in", () => {
    expect(metersOutside(L, at(900, 100))).toBe(0);
    expect(metersOutside(L, at(100, 900))).toBe(0);
    expect(metersOutside(L, at(600, 600))).toBeCloseTo(400, 0);
    expect(metersOutside(L, at(-30, 500))).toBeCloseTo(30, 0);
    expect(metersOutside([...L].reverse(), at(900, 100))).toBe(0);
  });

  it("works across the 180th meridian", () => {
    const square = [at(-300, 0, 180), at(300, 0, 180), at(300, 300, 180), at(-300, 300, 180)];
    expect(polygonProblem(square)).toBeNull();
    expect(metersOutside(square, at(200, 100, 180))).toBe(0);
    expect(metersOutside(square, at(-200, 100, 180))).toBe(0);
    expect(metersOutside(square, at(400, 100, 180))).toBeCloseTo(100, 0);
    expect(Math.abs(centreOf(square).lng)).toBeCloseTo(180, 4);
  });

  it("refuses what is not a site's outline", () => {
    expect(polygonProblem(L)).toBeNull();
    expect(openRing([...L, L[0] as (typeof L)[number]])).toEqual(L);
    expect(polygonProblem(L.slice(0, 2))).toMatch(/3 to 100/);
    expect(polygonProblem([at(0, 0), at(500, 500), at(500, 0), at(0, 500)])).toMatch(/cross/);
    expect(polygonProblem([at(0, 0), at(20, 0), at(20, 20)])).toMatch(/square metres/);
    expect(polygonProblem([at(0, 0), at(500, 0), at(500, 0), at(0, 500)])).toMatch(/twice/);
    expect(polygonProblem([at(0, 0), at(20_000, 0), at(0, 500)])).toMatch(/10 km/);
  });

  it("finds its centre of area", () => {
    const c = centreOf([at(0, 0), at(400, 0), at(400, 200), at(0, 200)]);
    expect(c.lat).toBeCloseTo(at(200, 100).lat, 6);
    expect(c.lng).toBeCloseTo(at(200, 100).lng, 6);
  });

  it("judges a stop: in, then out by more than 50 m", () => {
    const t = (min: number) => new Date(Date.UTC(2026, 11, 6, 12, min));
    const points = [
      { recordedAt: t(0), ...at(600, 600) },
      { recordedAt: t(5), ...at(900, 100) },
      { recordedAt: t(10), ...at(900, 230) }, // 30 m out: neither
      { recordedAt: t(20), ...at(900, 100) },
      { recordedAt: t(30), ...at(900, 300) },
      { recordedAt: t(35), ...at(900, 900) },
    ];
    expect(judgeStop(points, { polygon: L }, { arrival: null, since: t(0) }, 120_000, true)).toEqual({
      arrival: t(5),
      departure: t(30),
    });
  });
});
