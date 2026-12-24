import { describe, expect, it } from "vitest";
import { asEntry, type Chunk, type Estimated, projectSeen, type StopVisit } from "../../src/hos/parked.js";
import { CYCLES, HOUR, hoursLeft, MINUTE, midnights, type Statement } from "../../src/hos/rules.js";

const T0 = Date.parse("2026-11-09T06:00:00-06:00");
const days = midnights(T0 - 8 * 24 * HOUR, 60, "America/Chicago");
const rule = CYCLES["70_8"];
const h = (n: number) => T0 + n * HOUR;

const entered = (over: Partial<Statement> = {}): Statement => ({
  asOf: T0,
  status: "driving",
  drive: 11 * HOUR,
  window: 14 * HOUR,
  cycle: 50 * HOUR,
  breakIn: 8 * HOUR,
  restingSince: null,
  recap: [],
  split: null,
  ...over,
});

// A truck going east a degree every hour it moves.
function track() {
  const chunks: Chunk[] = [];
  let at = T0;
  let lng = -100;
  const add = (kind: Chunk["kind"], hours: number, east: number, steps: number) => {
    const to = at + Math.round(hours * HOUR);
    chunks.push({ kind, from: at, to, steps, south: 35, north: 35, west: lng, east: lng + east });
    at = to;
    lng += east;
    return t;
  };
  const t = {
    chunks,
    drive: (hours: number) => add("moving", hours, hours, 50),
    // In five minute pieces, as they are read.
    park: (hours: number) => {
      for (let left = Math.round(hours * 12); left > 0; left--) add("still", 1 / 12, 0, 1);
      return t;
    },
    silent: (hours: number, east = 0) => add("silent", hours, east, 1),
    nudge: (miles: number) => add("moving", 1 / 60, miles / 57, 1),
    // One stray position, miles off and back.
    stray: () => {
      chunks.push({
        kind: "moving",
        from: at,
        to: at + MINUTE,
        steps: 2,
        south: 35,
        north: 36,
        west: lng,
        east: lng,
      });
      at += MINUTE;
      return t;
    },
  };
  return t;
}
const seen = (
  s: Statement,
  chunks: Chunk[],
  now: number,
  stops: StopVisit[] = [],
  activity: Parameters<typeof projectSeen>[1] = null,
) => projectSeen(s, activity, { chunks, stops }, now, rule, days);
const left = (e: Estimated, now: number) => {
  if (!e.projection.usable) throw new Error(e.projection.reason);
  const l = hoursLeft(e.projection.clocks, now);
  const hours = (ms: number) => Math.round((ms / HOUR) * 100) / 100;
  return [hours(l.drive), hours(l.window), hours(l.cycle), hours(l.breakIn)];
};

describe("hours carried on from what the truck did", () => {
  it("counts the driving seen, and a break once parked 30 minutes", () => {
    const t = track().drive(5).park(0.5);
    expect(left(seen(entered(), t.chunks, h(5.5)), h(5.5))).toEqual([6, 8.5, 44.5, 8]);
    // One minute short, and it is still traffic.
    const short = track().drive(5).park(0.4);
    expect(left(seen(entered(), short.chunks, h(5.4)), h(5.4))).toEqual([5.6, 8.6, 44.6, 2.6]);
  });

  it("gives a break at a dock too: only driving counts against it", () => {
    const t = track().drive(5).park(1);
    const stop = { arrived: h(5), departed: null, lat: 35, lng: -95 };
    expect(left(seen(entered(), t.chunks, h(6), [stop]), h(6))).toEqual([6, 8, 44, 8]);
  });

  it("counts 10 hours parked as a rest, and gives its time back to the cycle", () => {
    const t = track().drive(5).park(9.9);
    const before = seen(entered(), t.chunks, h(14.9));
    expect(left(before, h(14.9))).toEqual([6, 0, 35.1, 8]);
    expect(before.estimate).toMatchObject({ rests: [], stay: { counted: "short", to: null } });
    t.park(0.2);
    const after = seen(entered(), t.chunks, h(15.1));
    expect(left(after, h(15.1))).toEqual([11, 14, 45, 8]);
    expect(after.estimate).toMatchObject({
      rests: [{ from: h(5) }],
      stay: { counted: "rest", from: h(5), to: null },
    });
    // And goes on from there the next day.
    t.drive(2);
    const next = t.chunks.at(-1)?.to as number;
    expect(left(seen(entered(), t.chunks, next), next)).toEqual([9, 12, 43, 6]);
  });

  it("restarts the cycle after 34 hours", () => {
    const t = track().drive(5).park(34.1);
    expect(left(seen(entered(), t.chunks, h(39.1)), h(39.1))).toEqual([11, 14, 70, 8]);
  });

  it("asks rather than count a long time at a pickup or delivery", () => {
    const t = track().drive(5).park(11).drive(1);
    for (const stop of [
      { arrived: h(5), departed: h(16), lat: null, lng: null },
      { arrived: null, departed: null, lat: 35, lng: -95 },
    ]) {
      const e = seen(entered(), t.chunks, h(17), [stop]);
      expect(e.projection).toEqual({ usable: false, reason: "may_have_rested" });
      expect(e.estimate?.stay).toMatchObject({ counted: "unconfirmed", atStop: true, to: h(16) });
      // What the driver may say of it, ready to enter.
      expect(asEntry(e.estimate?.stay?.offDuty as never, rule.limit)).toMatchObject({
        status: "off_duty",
        asOf: new Date(h(16)).toISOString(),
        restingSince: new Date(h(5)).toISOString(),
        driveMinutes: 660,
        windowMinutes: 840,
        cycleMinutes: 45 * 60,
        breakMinutes: 480,
      });
      expect(asEntry(e.estimate?.stay?.onDuty as never, rule.limit)).toMatchObject({
        status: "on_duty",
        restingSince: null,
        driveMinutes: 360,
        windowMinutes: 0,
        cycleMinutes: 34 * 60,
      });
    }
    // A sure rest afterwards settles it.
    t.park(10.5);
    const stop = { arrived: h(5), departed: h(16), lat: null, lng: null };
    expect(left(seen(entered(), t.chunks, h(27.5), [stop]), h(27.5))).toEqual([11, 14, 33, 8]);
  });

  it("counts what it did not see as driving, and doubts 10 hours of it", () => {
    const t = track().drive(2).park(1).silent(3).park(1);
    const e = seen(entered(), t.chunks, h(7));
    expect(left(e, h(7))).toEqual([6, 7, 43, 8]);
    expect(e.estimate?.rests).toEqual([]);
    const long = track().drive(2).park(1).silent(3).park(7);
    expect(seen(entered(), long.chunks, h(13)).projection).toEqual({
      usable: false,
      reason: "may_have_rested",
    });
    const away = track().drive(2).silent(11, 3).drive(1);
    expect(seen(entered(), away.chunks, h(14))).toMatchObject({
      projection: { usable: false, reason: "may_have_rested" },
    });
    // 10 sure hours count whatever came before them.
    const both = track().drive(2).silent(3).park(10.1);
    expect(left(seen(entered(), both.chunks, h(15.1)), h(15.1))).toEqual([11, 14, 45, 8]);
  });

  it("does not let a parked truck's silence run on as a rest", () => {
    const t = track().drive(2).park(1);
    const soon = seen(entered(), t.chunks, h(3.5));
    expect(left(soon, h(3.5))).toEqual([9, 10.5, 46.5, 8]);
    const later = seen(entered(), t.chunks, h(6));
    expect(left(later, h(6))).toEqual([6, 8, 44, 5]);
    expect(later.projection).toMatchObject({ assumedWorkedSince: h(3) });
    expect(seen(entered(), t.chunks, h(13)).projection).toEqual({ usable: false, reason: "may_have_rested" });
  });

  it("does not take a slow crawl for a parked truck", () => {
    const t = track();
    for (let i = 0; i < 12; i++)
      t.chunks.push({
        ...(track().park(1 / 12).chunks[0] as Chunk),
        from: h(i / 12),
        to: h((i + 1) / 12),
        west: -100 + i * 0.003,
        east: -100 + (i + 1) * 0.003,
      });
    expect(left(seen(entered(), t.chunks, h(1)), h(1))).toEqual([10, 13, 49, 7]);
  });

  it("starts the rest again when the truck was moved across the yard", () => {
    const t = track().drive(2).park(6).nudge(0.5).park(6);
    const e = seen(entered(), t.chunks, h(14) + MINUTE);
    expect(e.estimate?.rests).toEqual([]);
    expect(left(e, h(14) + MINUTE)[1]).toBe(0);
  });

  it("leaves a rest somebody entered alone until the truck goes somewhere", () => {
    const resting = entered({ status: "off_duty", drive: 3 * HOUR, window: 4 * HOUR });
    const t = track().park(4).nudge(0.5).park(2).stray().park(5);
    const still = seen(resting, t.chunks, h(11) + 2 * MINUTE);
    expect(still.estimate).toBeNull();
    expect(left(still, h(11) + 2 * MINUTE)).toEqual([11, 14, 50, 8]);
    t.drive(1);
    const gone = seen(resting, t.chunks, h(12) + 2 * MINUTE);
    expect(left(gone, h(12) + 2 * MINUTE)).toEqual([10, 13, 49, 7]);
    // Off after 6 hours: no rest, however long the driver meant to take.
    const early = track().park(6).drive(1);
    expect(left(seen(resting, early.chunks, h(7)), h(7))).toEqual([2, 0, 49, 7]);
  });

  it("leaves it to the stop times when they say sooner that a rest ended", () => {
    const resting = entered({ status: "off_duty" });
    const t = track().park(5).drive(1);
    const e = seen(resting, t.chunks, h(6), [], { at: h(2), departed: false });
    expect(e).toEqual({ projection: { usable: false, reason: "moved_since" }, estimate: null });
  });

  it("changes nothing without hours or positions, or with hours a week old", () => {
    expect(projectSeen(null, null, { chunks: track().park(1).chunks, stops: [] }, h(1), rule, days)).toEqual({
      projection: { usable: false, reason: "none" },
      estimate: null,
    });
    expect(left(seen(entered(), [], h(2)), h(2))).toEqual([9, 12, 48, 6]);
    expect(seen(entered(), track().drive(1).chunks, h(7 * 24 + 1)).projection).toEqual({
      usable: false,
      reason: "too_old",
    });
  });

  it("gives back at midnight what was worked eight days before, and enters it so", () => {
    const t = track().drive(5).park(11);
    const e = seen(entered({ recap: [2 * HOUR, 3 * HOUR] }), t.chunks, h(16));
    const entry = asEntry(e.estimate?.stay?.offDuty as never, rule.limit);
    // 6 am to 11 am worked; the stay ended at 10 pm, before midnight.
    expect(entry.recapMinutes).toEqual([120, 180, 0, 0, 0, 0, 0, 300]);
    expect(entry.recapMinutes.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4200 - entry.cycleMinutes);
  });
});
