import { describe, expect, it } from "vitest";
import { type Fix, haversineMiles, milesByDay } from "../../src/ifta/distance.js";
import { isIftaMember, jurisdictionAt, knownJurisdiction } from "../../src/ifta/jurisdictions.js";

// A drive in a straight line from a to b at mph, a fix every minute.
function drive(a: [number, number], b: [number, number], start: Date, mph: number, odometer?: number): Fix[] {
  const miles = haversineMiles(a[0], a[1], b[0], b[1]);
  const minutes = Math.ceil((miles / mph) * 60);
  const out: Fix[] = [];
  for (let i = 0; i <= minutes; i++) {
    const f = i / minutes;
    out.push({
      at: new Date(start.getTime() + i * 60_000),
      lat: a[0] + (b[0] - a[0]) * f,
      lng: a[1] + (b[1] - a[1]) * f,
      odometer: odometer === undefined ? null : odometer + miles * f,
    });
  }
  return out;
}

const NASHVILLE: [number, number] = [36.1627, -86.7816];
const JACKSON: [number, number] = [35.6145, -88.8139];
const MEMPHIS: [number, number] = [35.1495, -90.049];
const WEST_MEMPHIS: [number, number] = [35.1465, -90.1845];
const LITTLE_ROCK: [number, number] = [34.7465, -92.2896];
const ZONE = "America/Chicago";

describe("jurisdictions", () => {
  it("places points in states and provinces", () => {
    expect(jurisdictionAt(...NASHVILLE)).toBe("TN");
    expect(jurisdictionAt(...WEST_MEMPHIS)).toBe("AR");
    expect(jurisdictionAt(43.6532, -79.3832)).toBe("ON");
    expect(jurisdictionAt(38.8977, -77.0365)).toBe("DC");
    expect(jurisdictionAt(35, -60)).toBeNull();
    expect(knownJurisdiction("TN")).toBe(true);
    expect(knownJurisdiction("ZZ")).toBe(false);
    expect(isIftaMember("TN")).toBe(true);
    expect(isIftaMember("DC")).toBe(false);
    expect(isIftaMember("AK")).toBe(false);
  });

  // Real places near a line; Natural Earth's lines alone put about half on the
  // wrong side of it, or in the sea.
  it.each([
    ["Laredo", 27.5064, -99.5075, "TX"],
    ["the west side of Laredo", 27.505, -99.515, "TX"],
    ["Laughlin", 35.168, -114.573, "NV"],
    ["Washougal", 45.5826, -122.3534, "WA"],
    ["Dallesport", 45.62, -121.16, "WA"],
    ["Nuevo Laredo", 27.4779, -99.5496, "TAM"],
    ["Brownsville", 25.9017, -97.4975, "TX"],
    ["Matamoros", 25.8797, -97.5042, "TAM"],
    ["El Paso", 31.7587, -106.4869, "TX"],
    ["Ciudad Juárez", 31.7386, -106.487, "CHH"],
    ["San Ysidro", 32.552, -117.043, "CA"],
    ["Tijuana", 32.5332, -117.0193, "BCN"],
    ["Blaine", 48.9937, -122.7471, "WA"],
    ["Detroit", 42.3314, -83.0458, "MI"],
    ["Windsor", 42.3149, -83.0364, "ON"],
    ["Sault Ste. Marie, Ontario", 46.5136, -84.3358, "ON"],
    ["Fort Frances", 48.6103, -93.3974, "ON"],
    ["Calais", 45.1884, -67.2786, "ME"],
    ["St. Stephen", 45.1942, -67.2757, "NB"],
    ["The Dalles", 45.5946, -121.1787, "OR"],
    ["East Grand Forks", 47.93, -97.0245, "MN"],
    ["San Francisco", 37.7749, -122.4194, "CA"],
    ["the Golden Gate Bridge", 37.8199, -122.4783, "CA"],
    ["Key West", 24.5551, -81.78, "FL"],
    ["Halifax", 44.6488, -63.5752, "NS"],
  ])("puts %s on the right side of the line", (_name, lat, lng, code) => {
    expect(jurisdictionAt(lat, lng)).toBe(code);
  });

  it("leaves no gap or overlap in a line two states share", () => {
    // Across the Mississippi at Memphis, and the Kansas-Missouri line.
    for (const [lat, from, to, west, east] of [
      [35.1495, -90.2, -89.9, "AR", "TN"],
      [38.9, -94.7, -94.5, "KS", "MO"],
    ] as const) {
      const seen: Array<string | null> = [];
      for (let lng = from; lng <= to; lng += 0.0001) {
        const code = jurisdictionAt(lat, lng);
        if (code !== seen.at(-1)) seen.push(code);
      }
      expect(seen).toEqual([west, east]);
    }
  });

  it("is nowhere far out at sea", () => {
    expect(jurisdictionAt(27, -94)).toBeNull();
    expect(jurisdictionAt(43.5, -67)).toBeNull();
  });
});

describe("milesByDay", () => {
  const start = new Date("2026-10-05T13:00:00Z");

  it("counts one state's miles", () => {
    const fixes = drive(NASHVILLE, JACKSON, start, 60);
    const [day] = milesByDay(fixes, ZONE, new Set(["2026-10-05"]));
    const straight = haversineMiles(...NASHVILLE, ...JACKSON);
    expect(day?.miles).toBeCloseTo(straight, 0);
    expect([...(day?.byJurisdiction.keys() ?? [])]).toEqual(["TN"]);
    expect(day?.gaps).toBe(0);
    expect(day?.estimatedMiles).toBe(0);
    expect(day?.crossings).toHaveLength(0);
  });

  it("counts no miles in Mexico for a drive across Laredo", () => {
    const fixes = drive([27.505, -99.515], [27.505, -99.45], start, 60);
    const [day] = milesByDay(fixes, ZONE, new Set(["2026-10-05"]));
    expect([...(day?.byJurisdiction.keys() ?? [])]).toEqual(["TX"]);
    expect(day?.crossings).toHaveLength(0);
  });

  it("logs a crossing wherever between two fixes the line falls", () => {
    // The Kansas-Missouri line, with fixes a mile apart, shifted a little each time.
    for (let shift = 0; shift < 1; shift += 0.1) {
      const west = -94.7 - shift * 0.0185;
      const fixes = drive([38.9, west], [38.9, west + 0.2], start, 60);
      const [day] = milesByDay(fixes, ZONE, new Set(["2026-10-05"]));
      expect(day?.crossings.map((c) => [c.from, c.to])).toEqual([["KS", "MO"]]);
      expect(day?.crossings[0]?.lng).toBeCloseTo(-94.608, 1);
    }
  });

  it("splits across a border and logs the crossing", () => {
    const fixes = drive(MEMPHIS, LITTLE_ROCK, start, 60);
    const [day] = milesByDay(fixes, ZONE, new Set(["2026-10-05"]));
    const tn = day?.byJurisdiction.get("TN")?.miles ?? 0;
    const ar = day?.byJurisdiction.get("AR")?.miles ?? 0;
    expect(tn).toBeGreaterThan(0);
    expect(ar).toBeGreaterThan(100);
    expect(tn + ar).toBeCloseTo(day?.miles ?? 0, 5);
    // The Mississippi wanders, so a straight line may cross it more than once.
    const crossings = day?.crossings ?? [];
    expect(crossings[0]?.from).toBe("TN");
    expect(crossings.at(-1)?.to).toBe("AR");
    expect(crossings[0]?.at.getTime()).toBeGreaterThan(start.getTime());
  });

  it("counts a gap in a straight line and marks it estimated", () => {
    const fixes = drive(NASHVILLE, JACKSON, start, 60);
    const holed = [...fixes.slice(0, 10), ...fixes.slice(60)];
    const [day] = milesByDay(holed, ZONE, new Set(["2026-10-05"]));
    expect(day?.gaps).toBe(1);
    expect(day?.estimatedMiles).toBeGreaterThan(40);
    expect(day?.miles).toBeCloseTo(haversineMiles(...NASHVILLE, ...JACKSON), 0);
  });

  it("takes the odometer across a gap when it is plausible", () => {
    const fixes = drive(NASHVILLE, JACKSON, start, 60, 1000);
    const last = fixes.at(-1) as Fix;
    // The road was 10% longer than the straight line.
    const road = [
      { ...(fixes[0] as Fix) },
      { ...last, odometer: 1000 + ((last.odometer as number) - 1000) * 1.1 },
    ];
    const [day] = milesByDay(road, ZONE, new Set(["2026-10-05"]));
    expect(day?.gaps).toBe(1);
    // The total is the odometer's; the split between states is still a guess.
    expect(day?.estimatedMiles).toBeCloseTo(day?.miles ?? 0, 5);
    expect(day?.odometerMiles).toBeCloseTo(day?.miles ?? 0, 5);
    expect(day?.miles).toBeCloseTo(haversineMiles(...NASHVILLE, ...JACKSON) * 1.1, 0);
  });

  it("ignores jitter while parked and a stop is no gap", () => {
    const parked: Fix[] = [];
    for (let i = 0; i < 180; i++) {
      parked.push({
        at: new Date(start.getTime() + i * 60_000),
        lat: NASHVILLE[0] + (i % 2) * 0.0003,
        lng: NASHVILLE[1],
        odometer: null,
      });
    }
    const [day] = milesByDay(parked, ZONE, new Set(["2026-10-05"]));
    expect(day?.miles).toBe(0);
    expect(day?.gaps).toBe(0);
  });

  it("drops a glitch", () => {
    const fixes = drive(NASHVILLE, JACKSON, start, 60);
    const glitched = [...fixes];
    glitched.splice(30, 0, {
      at: new Date((fixes[29] as Fix).at.getTime() + 1000),
      lat: 40,
      lng: -80,
      odometer: null,
    });
    const [day] = milesByDay(glitched, ZONE, new Set(["2026-10-05"]));
    expect(day?.miles).toBeCloseTo(haversineMiles(...NASHVILLE, ...JACKSON), 0);
  });

  const COLUMBUS: [number, number] = [39.9612, -82.9988];
  const BATON_ROUGE: [number, number] = [30.4515, -91.1871];
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
  const parkedAt = (p: [number, number], from: number, count: number, every: number): Fix[] =>
    Array.from({ length: count }, (_, i) => ({
      at: at(from + i * every),
      lat: p[0] + (i % 2) * 0.0003,
      lng: p[1],
      odometer: null,
    }));

  it("drops one stale fix far away while parked", () => {
    // Eight hours in Nashville, a fix every 5 minutes, one fix from Columbus,
    // then four more hours in Nashville.
    const fixes = [
      ...parkedAt(NASHVILLE, 0, 96, 5),
      { at: at(482), lat: COLUMBUS[0], lng: COLUMBUS[1], odometer: null },
      ...parkedAt(NASHVILLE, 485, 48, 5),
    ];
    const [day] = milesByDay(fixes, "UTC", new Set(["2026-10-05"]));
    expect(day?.miles).toBe(0);
    expect(day?.jumps).toBe(0);
    expect([...(day?.byJurisdiction.keys() ?? [])]).toEqual([]);
  });

  it("drops a glitch right after a gap", () => {
    const fixes = drive(NASHVILLE, JACKSON, start, 60);
    // 15 minutes with no fix, then a fix in Louisiana, then the drive goes on.
    const holed = [
      ...fixes.slice(0, 30),
      { at: (fixes[45] as Fix).at, lat: BATON_ROUGE[0], lng: BATON_ROUGE[1], odometer: null },
      ...fixes.slice(46),
    ];
    const [day] = milesByDay(holed, ZONE, new Set(["2026-10-05"]));
    expect(day?.miles).toBeCloseTo(haversineMiles(...NASHVILLE, ...JACKSON), 0);
    expect([...(day?.byJurisdiction.keys() ?? [])]).toEqual(["TN"]);
    expect(day?.gaps).toBe(1);
  });

  it("restarts after a jump two fixes agree on, counting nothing for it", () => {
    const fixes = [...parkedAt(NASHVILLE, 0, 12, 5), ...parkedAt(COLUMBUS, 61, 12, 5)];
    const [day] = milesByDay(fixes, "UTC", new Set(["2026-10-05"]));
    expect(day?.miles).toBe(0);
    expect(day?.jumps).toBe(1);
  });

  it("puts a stretch on the local day of its later fix", () => {
    // 04:30Z to 05:30Z is 23:30 to 00:30 in Chicago (CDT).
    const fixes = drive(NASHVILLE, JACKSON, new Date("2026-10-06T04:30:00Z"), 60);
    const days = milesByDay(fixes, ZONE, new Set(["2026-10-05", "2026-10-06"]));
    expect(days.map((d) => d.day)).toEqual(["2026-10-05", "2026-10-06"]);
    const total = days.reduce((s, d) => s + d.miles, 0);
    expect(total).toBeCloseTo(haversineMiles(...NASHVILLE, ...JACKSON), 0);
    expect(days[0]?.miles).toBeGreaterThan(20);
    expect(days[1]?.miles).toBeGreaterThan(20);
  });
});
