import { describe, expect, it } from "vitest";
import { type CertainTrip, certaintiesOf } from "../../src/attention/certain.js";
import { HOUR } from "../../src/hos/rules.js";
import { leastTime, soonest } from "../../src/hos/soonest.js";
import type { TripStopRecord } from "../../src/trips/store.js";

// Calling a trip certainly late: never one that somebody could make.

const hours = (ms: number) => Math.round((ms / HOUR) * 10) / 10;
const DALLAS = { lat: 32.78, lng: -96.8, state: "TX" };
const PHOENIX = { lat: 33.45, lng: -112.07, state: "AZ" };
const SHERIDAN = { lat: 44.8, lng: -106.96, state: "WY" };
const SUWANEE = { lat: 34.05, lng: -84.07, state: "GA" };
const CALGARY = { lat: 51.05, lng: -114.07, state: "AB" };
const HOUSTON = { lat: 29.76, lng: -95.37, state: "TX" };

describe("the least time to drive", () => {
  it("rests ten hours between stretches of thirteen, and half an hour after eight", () => {
    expect([0, 8, 8.5, 13, 13.5, 26, 26.5].map((h) => hours(leastTime(h * HOUR, true)))).toEqual([
      0, 8, 9, 13.5, 23.5, 36, 46.5,
    ]);
    expect(hours(leastTime(30 * HOUR, false))).toBe(30);
  });
});

describe("the soonest arrival", () => {
  const start = { at: DALLAS, time: 0, offBy: 0, rests: true };
  it("goes straight there, and counts no distance where a place is not known", () => {
    // 885 miles.
    expect(hours(soonest(start, PHOENIX))).toBe(12.3);
    expect(soonest(start, null)).toBe(0);
    expect(soonest({ ...start, offBy: 2_000 }, PHOENIX)).toBe(0);
    expect(soonest({ ...start, at: null }, PHOENIX)).toBe(0);
  });
});

const NOW = new Date("2026-06-01T12:00:00Z");
const at = (h: number) => new Date(NOW.getTime() + h * HOUR);
type Place = typeof DALLAS;
const stop = (id: string, place: Place, o: Partial<TripStopRecord> & { due?: number } = {}) =>
  ({
    id,
    place: { state: place.state },
    directions: { at: place },
    plannedStart: o.due === undefined ? null : at(o.due),
    plannedEnd: null,
    unscheduled: false,
    actualArrival: null,
    actualDeparture: null,
    skippedAt: null,
    grace: { minutes: 0, source: null },
    ...o,
  }) as unknown as TripStopRecord;
const trip = (stops: TripStopRecord[], o: Partial<CertainTrip> = {}): CertainTrip => ({
  id: "t",
  truckId: "k",
  coDriverId: null,
  crewSince: at(-100),
  dispatchedAt: at(-100),
  stops,
  ...o,
});
const fix = (place: { lat: number; lng: number }, h: number, accuracyMeters: number | null = null) => ({
  lat: place.lat,
  lng: place.lng,
  accuracyMeters,
  recordedAt: at(h),
});
const late = (t: CertainTrip, ...fixes: ReturnType<typeof fix>[]) => {
  const [found = null] = certaintiesOf(t, fixes, NOW, 30);
  return found && [found.stopId, hours(found.lateBy)];
};

describe("trips certain to be late", () => {
  const wyoming = trip([stop("p", SHERIDAN, { due: 18 }), stop("d", PHOENIX, { due: 200 })]);

  it("knows a pickup across the country, but not where the truck is unknown", () => {
    // 1,450 miles: 19.4 hours of driving and a rest.
    const found = late(wyoming, fix(SUWANEE, 0)) as [string, number];
    expect(found[0]).toBe("p");
    expect(found[1]).toBeGreaterThan(10);
    expect(late(wyoming)).toBeNull();
    // Two drivers go on without one: 1.4 hours late.
    const team = late({ ...wyoming, coDriverId: "b" }, fix(SUWANEE, 0)) as [string, number];
    expect(team[1]).toBeLessThan(2);
  });

  it("needs its latest signs to agree, so a stray position says nothing", () => {
    expect(late(wyoming, fix(SUWANEE, 0), fix(SHERIDAN, -0.1))).toBeNull();
    expect(
      late(wyoming, fix(SUWANEE, 0), fix(SUWANEE, -1), fix(SUWANEE, -2), fix(SHERIDAN, -30)),
    ).not.toBeNull();
    // Nor one that may be anywhere, nor one so old that the truck may be there by now.
    expect(late(wyoming, fix(SUWANEE, 0, 2_000_000))).toBeNull();
    expect(late(wyoming, fix(SUWANEE, -20))).toBeNull();
  });

  it("counts from the last stop reached, but charges a new driver no rest of the last one's", () => {
    // Dallas to Sheridan, some 980 miles straight: 13.1 hours and a rest.
    const left = [
      stop("p", DALLAS, { due: -12, actualArrival: at(-11), actualDeparture: at(-10) }),
      stop("d", SHERIDAN, { due: 7 }),
    ];
    expect(late(trip(left))?.[0]).toBe("d");
    expect(late(trip(left, { crewSince: at(-1) }))).toBeNull();
    // No departure: it may have left as soon as it came.
    const early = [stop("p", DALLAS, { due: 0, actualArrival: at(-20) }), stop("d", PHOENIX, { due: 5 })];
    expect(late(trip(early))).toBeNull();
  });

  it("does not send a truck back to a stop it may have passed with no time recorded", () => {
    // Near Flagstaff, 120 miles short of Phoenix, with Albuquerque behind it.
    const albuquerque = { lat: 35.08, lng: -106.65, state: "NM" };
    const passed = trip([
      stop("p", DALLAS, { due: -20, actualArrival: at(-20), actualDeparture: at(-19) }),
      stop("w", albuquerque),
      stop("d", PHOENIX, { due: 5 }),
    ]);
    expect(late(passed, fix({ lat: 35.2, lng: -111.6 }, 0))).toBeNull();
  });

  it("counts no rests where other rules may let a driver go on", () => {
    // Some 1,220 miles straight to Calgary: 16 hours of driving.
    const from = fix(PHOENIX, 0);
    const abroad = trip([stop("p", CALGARY, { due: 18 }), stop("d", DALLAS, { due: 300 })]);
    expect(late(abroad, from)).toBeNull();
    const one = trip([
      stop("a", HOUSTON, { due: 100 }),
      stop("b", DALLAS, { due: 100 }),
      stop("c", HOUSTON, { due: 100 }),
      stop("d", DALLAS, { due: 100 }),
      stop("e", HOUSTON, { due: 16 }),
    ]);
    expect(late(one, fix(DALLAS, 0))).toBeNull();
    const out = trip([stop("p", DALLAS, { due: 22 }), stop("d", PHOENIX, { due: 300 })]);
    expect(late(out, fix(CALGARY, 0))).toBeNull();
  });

  it("leaves out stops skipped, not yet booked, and late by less than counts", () => {
    const near = fix(DALLAS, 0);
    expect(late(trip([stop("p", PHOENIX, { due: 1 }), stop("d", DALLAS)]), near)?.[0]).toBe("p");
    expect(
      late(trip([stop("p", PHOENIX, { due: 1, skippedAt: at(-1) }), stop("d", DALLAS)]), near),
    ).toBeNull();
    expect(
      late(trip([stop("p", PHOENIX, { due: 1, unscheduled: true }), stop("d", DALLAS)]), near),
    ).toBeNull();
    expect(late(trip([stop("p", PHOENIX, { due: 12 }), stop("d", DALLAS)]), near)).toBeNull();
  });

  it("leaves out a stop within its grace, and counts past it from the booked time", () => {
    const near = fix(DALLAS, 0);
    // 12.3 hours away, due in 10: 2.3 late.
    const graced = (minutes: number) =>
      trip([stop("p", PHOENIX, { due: 10, grace: { minutes, source: "customer" } }), stop("d", DALLAS)]);
    expect(late(graced(180), near)).toBeNull();
    expect(late(graced(120), near)).toEqual(late(graced(0), near));
    expect(late(graced(120), near)?.[0]).toBe("p");
  });
});
