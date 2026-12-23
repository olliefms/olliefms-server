import { describe, expect, it } from "vitest";
import { haversineMiles } from "../../src/ifta/distance.js";
import {
  decodeHighways,
  driveOver,
  encodeHighways,
  FREEWAY,
  HIGHWAY,
  highwayRouter,
  type MapEdge,
  RAMP,
  ROAD,
  UNITS,
} from "../../src/routing/highways.js";
import type { Point } from "../../src/routing/legs.js";
import { MAX_LINE_POINTS } from "../../src/routing/line.js";
import { RouterUnavailable } from "../../src/routing/router.js";

// A small map in Kansas, a tenth of a degree to a step of its grid.
const at = (x: number, y: number): Point => ({ lat: 38 + y / 10, lng: -98 + x / 10 });
const unit = (p: Point) => [Math.round(p.lng * UNITS), Math.round(p.lat * UNITS)] as [number, number];
const length = (pts: Point[]) =>
  pts.slice(1).reduce((n, p, i) => n + haversineMiles(pts[i]?.lat ?? 0, pts[i]?.lng ?? 0, p.lat, p.lng), 0);

function mapOf(roads: Array<[number, ...Point[]]>, streets: Point[] = []) {
  const met = (p: Point) => streets.some((s) => s.lat === p.lat && s.lng === p.lng);
  const nodes: Array<[number, number]> = [];
  const nodeOf = (p: Point) => {
    const [x, y] = unit(p);
    const i = nodes.findIndex((n) => n[0] === x && n[1] === y);
    return i >= 0 ? i : nodes.push([x, y]) - 1;
  };
  const edges: MapEdge[] = roads.map(([cls, ...pts]) => ({
    a: nodeOf(pts[0] as Point),
    b: nodeOf(pts.at(-1) as Point),
    cls,
    miles: length(pts),
    pts: pts.flatMap(unit),
    streets: [met(pts[0] as Point), met(pts.at(-1) as Point)],
  }));
  return decodeHighways(encodeHighways(edges, (n) => nodes[n] as [number, number]));
}

describe("the highway map's file", () => {
  it("comes back as it was, whichever way an edge was drawn", async () => {
    const m = await mapOf([
      [ROAD, at(1, 0), at(1, 1), at(0, 1), at(0, 0)],
      [FREEWAY, at(0, 0), at(-3, -2)],
    ]);
    expect([m.nodes, m.edges]).toEqual([3, 2]);
    const e = m.cls.indexOf(ROAD);
    const [a, b] = [m.a[e] as number, m.b[e] as number];
    expect([m.x[a], m.y[a]]).toEqual(unit(at(0, 0)));
    expect([m.x[b], m.y[b]]).toEqual(unit(at(1, 0)));
    const inner = [m.from[e] as number, m.from[e + 1] as number] as const;
    expect([...m.px.slice(...inner)]).toEqual([unit(at(0, 1))[0], unit(at(1, 1))[0]]);
    expect([...m.py.slice(...inner)]).toEqual([unit(at(0, 1))[1], unit(at(1, 1))[1]]);
    expect(m.miles[e]).toBeCloseTo(length([at(1, 0), at(1, 1), at(0, 1), at(0, 0)]), 2);
  });

  it("is refused cut short", async () => {
    await expect(decodeHighways(Uint8Array.of(130))).rejects.toThrow(/ends early/);
  });
});

describe("driving over it", () => {
  it("goes along the roads, and by the freeway when it is little longer", async () => {
    const m = await mapOf([
      [ROAD, at(0, 0), at(10, 0)],
      [ROAD, at(0, 0), at(0, 1)],
      [FREEWAY, at(0, 1), at(10, 1)],
      [ROAD, at(10, 1), at(10, 0)],
    ]);
    const way = await driveOver(m, at(0, 0), at(10, 0));
    expect(way?.line.map((p) => p.lat.toFixed(1))).toEqual(["38.0", "38.1", "38.1", "38.0"]);
    expect(way?.miles).toBeCloseTo(length([at(0, 0), at(0, 1), at(10, 1), at(10, 0)]), 1);
  });

  it("joins a road between its junctions, and drives part of it", async () => {
    const m = await mapOf([[HIGHWAY, at(0, 0), at(5, 1), at(10, 0)]]);
    const way = await driveOver(m, at(8, 0.4), at(2, 0.4));
    expect(way?.miles).toBeCloseTo(length([at(8, 0.4), at(5, 1), at(2, 0.4)]), 1);
    expect(way?.line.map((p) => p.lng.toFixed(1))).toEqual(["-97.2", "-97.5", "-97.8"]);
  });

  it("gets on a freeway only by a ramp", async () => {
    const freeway: [number, ...Point[]] = [FREEWAY, at(0, 0), at(10, 0)];
    expect(await driveOver(await mapOf([freeway]), at(3, 0), at(8, 0))).toBeNull();
    // A ramp is a way on only where a street meets it.
    const ramps: Array<[number, ...Point[]]> = [
      [RAMP, at(0, 0), at(0, 0.1)],
      [RAMP, at(10, 0), at(10, 0.1)],
    ];
    expect(await driveOver(await mapOf([freeway, ...ramps]), at(0, 0.2), at(10, 0.2))).toBeNull();
    const m = await mapOf([freeway, ...ramps], [at(0, 0.1), at(10, 0.1)]);
    const way = await driveOver(m, at(0, 0.2), at(10, 0.2));
    // The streets at each end count for more than a straight line.
    expect(way?.miles).toBeCloseTo(
      length([at(0, 0.1), at(0, 0), at(10, 0), at(10, 0.1)]) + 2 * 1.3 * 0.691,
      1,
    );
    expect(way?.line[0]).toEqual(at(0, 0.2));
    expect(way?.line.at(-1)).toEqual(at(10, 0.2));
  });

  it("counts the slow miles at the end they are at", async () => {
    // Forty miles or so of freeway, then a road.
    const m = await mapOf(
      [
        [RAMP, at(0, 0), at(0, 0.1)],
        [FREEWAY, at(0, 0), at(8, 0)],
        [ROAD, at(8, 0), at(10, 0)],
      ],
      [at(0, 0.1)],
    );
    const mph = async (from: Point, to: Point) => {
      const [miles, seconds] = (await driveOver(m, from, to))?.pace.findLast(([left]) => left < 9) ?? [0, 1];
      return miles / (seconds / 3_600);
    };
    expect(await mph(at(0, 0.1), at(10, 0))).toBeCloseTo(40, 0);
    expect(await mph(at(10, 0), at(0, 0.1))).toBeGreaterThan(50);
  });

  it("says there is no way where there is none", async () => {
    const m = await mapOf([
      [ROAD, at(0, 0), at(3, 0)],
      [ROAD, at(20, 0), at(23, 0)],
    ]);
    expect(await driveOver(m, at(0, 0), at(22, 0))).toBeNull();
    expect(await driveOver(m, at(0, 0), at(3, 9))).toBeNull();
  });

  it("takes two places next door to have a street between them, but not across the water", async () => {
    const near = await mapOf([[ROAD, at(0, 0), at(0, 0.1), at(0.1, 0.1), at(0.1, 0)]]);
    const [a, b] = [at(0, 0), at(0.1, 0)];
    expect(await driveOver(near, a, b)).toEqual({
      miles: expect.closeTo(1.3 * length([a, b]), 2),
      line: [a, b],
      pace: expect.any(Array),
    });
    const far = await mapOf([[ROAD, at(0, 0), at(0, 1), at(0.1, 1), at(0.1, 0)]]);
    expect((await driveOver(far, a, b))?.miles).toBeGreaterThan(13);
  });
});

describe("the map that ships", () => {
  const router = highwayRouter();
  // By the usual figures for these drives.
  it.each([
    ["Dallas to Memphis", 453, [32.777, -96.797], [35.149, -90.049]],
    ["Fargo to Billings", 606, [46.877, -96.789], [45.783, -108.501]],
    ["New York to Chicago", 790, [40.713, -74.006], [41.878, -87.63]],
    ["Seattle to Los Angeles", 1135, [47.606, -122.332], [34.053, -118.243]],
    ["Anchorage to Fairbanks", 360, [61.22, -149.9], [64.84, -147.72]],
    // By US highways the data has holes in.
    ["Escanaba to Manistique", 55, [45.745, -87.065], [45.958, -86.246]],
    ["Lamar to Boise City", 97, [38.087, -102.62], [36.73, -102.513]],
  ])("drives %s in about %i miles", async (_, miles, from, to) => {
    const [a, b] = [from, to].map(([lat, lng]) => ({ lat, lng }) as Point) as [Point, Point];
    const way = await router.route(a, b, false);
    expect(Math.abs((way?.miles ?? 0) / miles - 1)).toBeLessThan(0.02);
    expect(way?.line.length).toBeLessThanOrEqual(MAX_LINE_POINTS);
    // Averages a truck could keep, whichever roads it takes.
    const [paceMiles, seconds] = way?.pace.at(-1) ?? [0, 1];
    expect(paceMiles).toBeCloseTo(way?.miles ?? 0, 0);
    expect(paceMiles / (seconds / 3_600)).toBeGreaterThan(40);
    expect(paceMiles / (seconds / 3_600)).toBeLessThanOrEqual(58.1);
    // The line is as long as it says.
    expect(Math.abs(length(way?.line ?? []) / (way?.miles ?? 1) - 1)).toBeLessThan(0.03);
  });

  it("keeps trucks off New York's parkways", async () => {
    // White Plains to Poughkeepsie: the Taconic goes straight there.
    const way = await router.route({ lat: 41.034, lng: -73.763 }, { lat: 41.7, lng: -73.92 }, false);
    const taconic = { lat: 41.42, lng: -73.81 };
    const near = Math.min(
      ...(way?.line ?? []).map((p) => haversineMiles(p.lat, p.lng, taconic.lat, taconic.lng)),
    );
    expect(near).toBeGreaterThan(1);
  });

  it("leaves a truck stop by its own exit", async () => {
    // Interstate 80 exit 284 at Walcott, Iowa, where only streets meet the ramps.
    const stop = { lat: 41.6175, lng: -90.7785 };
    const way = await router.route(stop, { lat: 41.6, lng: -93.61 }, false);
    const on = way?.line[1] as Point;
    expect(haversineMiles(stop.lat, stop.lng, on.lat, on.lng)).toBeLessThan(0.5);
  });

  it("goes round a bay, not over it", async () => {
    // San Francisco to Tiburon, 6 miles over the water.
    const way = await router.route({ lat: 37.79, lng: -122.41 }, { lat: 37.873, lng: -122.456 }, false);
    expect(way?.miles).toBeGreaterThan(10);
    // Galveston to Port Bolivar, by a ferry it doesn't know.
    const long = await router.route({ lat: 29.3, lng: -94.79 }, { lat: 29.39, lng: -94.75 }, false);
    expect(long?.miles).toBeGreaterThan(100);
  });

  it("does not leave the country or cross the sea", async () => {
    const detroit = { lat: 42.331, lng: -83.046 };
    expect(await router.route(detroit, { lat: 42.3, lng: -83.03 }, false)).toBeNull();
    expect(await router.route({ lat: 21.31, lng: -157.86 }, detroit, false)).toBeNull();
  });

  it("is asked for again after it could not be read", async () => {
    let reads = 0;
    const broken = highwayRouter(async () => {
      reads += 1;
      throw new Error("no such file");
    });
    for (let i = 0; i < 2; i++) {
      await expect(broken.route(at(0, 0), at(1, 0), false)).rejects.toBeInstanceOf(RouterUnavailable);
    }
    expect(reads).toBe(2);
  });
});
