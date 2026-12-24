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
  const add = (kind: Chunk["kind"], hours: number, east: number) => {
    const to = at + Math.round(hours * HOUR);
    chunks.push({ kind, from: at, to, south: 35, north: 35, west: lng, east: lng + east });
    at = to;
    lng += east;
    return t;
  };
  const t = {
    chunks,
    drive: (hours: number) => add("moving", hours, hours),
    // In five minute pieces, as they are read.
    park: (hours: number) => {
      for (let left = Math.round(hours * 12); left > 0; left--) add("still", 1 / 12, 0);
      return t;
    },
    silent: (hours: number, east = 0) => add("silent", hours, east),
    nudge: (miles: number) => add("moving", 1 / 60, miles / 57),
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

  it("counts a long time at a pickup or delivery as a rest too, and says where it was", () => {
    const t = track().drive(5).park(11).drive(1);
    for (const stop of [
      { arrived: h(5), departed: h(16), lat: null, lng: null },
      { arrived: null, departed: null, lat: 35, lng: -95 },
    ]) {
      const e = seen(entered(), t.chunks, h(17), [stop]);
      expect(left(e, h(17))).toEqual([10, 13, 44, 7]);
      expect(e.estimate?.rests).toEqual([{ from: h(5), to: h(16) }]);
      expect(e.estimate?.stay).toMatchObject({ counted: "rest", atStop: true, to: h(16) });
      // What the driver may say of it, ready to enter.
      expect(asEntry(e.estimate?.stay?.offDuty as never, rule.limit)).toMatchObject({
        // Over since: back on duty, with the rest in it.
        status: "on_duty",
        asOf: new Date(h(16)).toISOString(),
        restingSince: null,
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
  });

  it("takes a truck silent where it stood for parked there, unless it is known to have gone", () => {
    const t = track().drive(2).park(1).silent(3).park(1);
    const e = seen(entered(), t.chunks, h(7));
    expect(left(e, h(7))).toEqual([9, 7, 43, 8]);
    expect(e.estimate?.rests).toEqual([]);
    // A tablet that sends nothing off its charger, through a night.
    const night = track().drive(2).silent(11).park(0.25);
    const rested = seen(entered(), night.chunks, h(13.25));
    expect(left(rested, h(13.25))).toEqual([11, 14, 48, 8]);
    expect(rested.estimate?.rests).toEqual([{ from: h(2), to: h(13.25) }]);
    // At a stop far away in between: it went there and came back.
    const far = { lat: 35, lng: -95 };
    for (const at of [
      { arrived: h(5), departed: h(6) },
      { arrived: null, departed: h(6) },
    ]) {
      const e = seen(entered(), night.chunks, h(13.25), [{ ...at, ...far }]);
      expect(e.projection).toEqual({ usable: false, reason: "too_old" });
      expect(e.estimate?.rests).toEqual([]);
    }
    // Here, at some other time, or left late on paper, says nothing against it.
    for (const stop of [
      { arrived: h(-3), departed: h(6), ...far },
      { arrived: h(5), departed: h(6), lat: 35, lng: -98 },
      { arrived: h(1), departed: h(1.5), ...far },
    ]) {
      expect(seen(entered(), night.chunks, h(13.25), [stop]).estimate?.rests).toHaveLength(1);
    }
    // An odometer that turned.
    (night.chunks[1] as Chunk).miles = 80;
    expect(seen(entered(), night.chunks, h(13.25)).projection.usable).toBe(false);
  });

  it("does not take a silence begun before the entry on trust when it is known to have driven", () => {
    const t = track().silent(10.2).park(0.1);
    (t.chunks[0] as Chunk).spans = h(-2);
    const at = h(10.3);
    const onDuty = entered({ status: "on_duty" });
    expect(seen(onDuty, t.chunks, at).estimate?.rests).toHaveLength(1);
    // Entered as driving in the middle of it.
    expect(seen(entered(), t.chunks, at).projection).toEqual({ usable: false, reason: "too_old" });
    // At a stop far away shortly before the entry.
    const far = { lat: 35, lng: -95, arrived: null, departed: h(-0.1) };
    expect(seen(onDuty, t.chunks, at, [far]).projection.usable).toBe(false);
  });

  it("keeps an entered rest through a move across the yard and a silent night", () => {
    const resting = entered({ status: "off_duty", drive: HOUR, window: HOUR });
    const t = track().park(0.5).nudge(0.35).silent(9.7).drive(0.5);
    const now = t.chunks.at(-1)?.to as number;
    expect(left(seen(resting, t.chunks, now), now)[1]).toBe(13.5);
  });

  it("counts being out of sight as driving, and knows nothing after 10 hours of it", () => {
    const away = track().drive(2).silent(11, 3).drive(1);
    expect(seen(entered(), away.chunks, h(14))).toMatchObject({
      projection: { usable: false, reason: "too_old" },
      estimate: { stay: null },
    });
    // 10 hours parked count whatever came before them.
    const both = track().drive(2).silent(3, 3).park(10.1);
    expect(left(seen(entered(), both.chunks, h(15.1)), h(15.1))).toEqual([11, 14, 45, 8]);
  });

  it("does not let a parked truck's silence run on as a rest", () => {
    const t = track().drive(2).park(1);
    const soon = seen(entered(), t.chunks, h(3.5));
    expect(left(soon, h(3.5))).toEqual([9, 10.5, 46.5, 8]);
    const later = seen(entered(), t.chunks, h(6));
    expect(left(later, h(6))).toEqual([6, 8, 44, 5]);
    expect(later.projection).toMatchObject({ assumedWorkedSince: h(3) });
    const lost = seen(entered(), t.chunks, h(13));
    expect(lost.projection).toEqual({ usable: false, reason: "too_old" });
    // Where it was last seen may still be put right.
    expect(lost.estimate?.stay).toMatchObject({ from: h(2), to: null });
    // Heard from again where it was: it stood there all along.
    t.silent(10).park(0.1);
    expect(left(seen(entered(), t.chunks, h(13.1)), h(13.1))).toEqual([11, 14, 48, 8]);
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
    const t = track().park(4).nudge(0.5).park(7);
    const still = seen(resting, t.chunks, h(11) + MINUTE);
    expect(still.estimate).toBeNull();
    expect(left(still, h(11) + MINUTE)).toEqual([11, 14, 50, 8]);
    t.drive(1);
    const gone = seen(resting, t.chunks, h(12) + MINUTE);
    expect(left(gone, h(12) + MINUTE)).toEqual([10, 13, 49, 7]);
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

  it("ends an entered rest however short or halting the drive away was", () => {
    const resting = entered({ status: "off_duty", drive: 3 * HOUR, window: 4 * HOUR });
    // Two miles to a shop after three hours, and a long time there.
    const shop = track().park(3).drive(0.04).park(8);
    const at = shop.chunks.at(-1)?.to as number;
    const e = seen(resting, shop.chunks, at);
    expect(left(e, at)[1]).toBe(0);
    expect(e.estimate?.stay).toMatchObject({ counted: "short", to: null });
    // Out of a queue in steps of a third of a mile, none of them a trip.
    const queue = track().park(3);
    for (let i = 0; i < 5; i++) queue.nudge(0.35).park(1);
    const end = queue.chunks.at(-1)?.to as number;
    expect(seen(resting, queue.chunks, end).estimate).not.toBeNull();
    expect(left(seen(resting, queue.chunks, end), end)[1]).toBe(0);
    // Crept away in short steps: from when it left, not from when it was a mile off.
    const crept = track().park(9.9);
    for (let i = 0; i < 6; i++) crept.nudge(0.3).park(0.25);
    const last = crept.chunks.at(-1)?.to as number;
    expect(left(seen(resting, crept.chunks, last), last)[1]).toBe(0);
    // Forgotten, with positions far apart: gone all the same.
    const far = track().park(3).silent(2, 3).park(0.5);
    expect(left(seen(resting, far.chunks, h(5.5)), h(5.5))[0]).toBeLessThanOrEqual(1);
  });

  it("does not take an entered rest on trust once the truck went unseen", () => {
    const resting = entered({ status: "off_duty", drive: HOUR, window: HOUR });
    // Silent through the night, then seen on the road, or parked, far away.
    for (const t of [track().silent(11.5, 5).drive(0.5), track().silent(11.5, 5).park(0.5)]) {
      (t.chunks[0] as Chunk).spans = h(-0.5);
      expect(seen(resting, t.chunks, h(12)).projection).toEqual({ usable: false, reason: "too_old" });
    }
    // First seen at all when it drove.
    const first = track().silent(11.5).drive(0.5);
    expect(seen(resting, first.chunks.slice(1), h(12)).projection).toEqual({
      usable: false,
      reason: "too_old",
    });
    // Silent, but where it was: the entry stands.
    const there = track().silent(11).park(0.5).drive(0.5);
    expect(left(seen(resting, there.chunks, h(12)), h(12))).toEqual([10.5, 13.5, 49.5, 7.5]);
    // Back where it was, by an odometer that turned.
    const round = track().park(9.9);
    round.chunks.push({
      ...(round.chunks.at(-1) as Chunk),
      kind: "moving",
      from: h(9.9),
      to: h(10),
      miles: 20,
    });
    expect(left(seen(resting, round.chunks, h(10)), h(10))[1]).toBe(0);
  });

  it("keeps a rest entered just after parking", () => {
    const resting = entered({ status: "off_duty", drive: HOUR, window: HOUR });
    const t = track().drive(0.05).park(9);
    const at = t.chunks.at(-1)?.to as number;
    (t.chunks[0] as Chunk).spans = h(-0.5);
    const e = seen(resting, t.chunks, at);
    expect(e.estimate).toBeNull();
    expect(left(e, at)[2]).toBe(50);
  });

  it("knows a stop by its place, whatever times were recorded for it", () => {
    const t = track().drive(5).park(11);
    const there = { lat: 35, lng: -95 };
    for (const [arrived, departed] of [
      [h(15.9), null],
      [h(1), h(2)],
      [null, null],
    ] as const) {
      const e = seen(entered(), t.chunks, h(16), [{ arrived, departed, ...there }]);
      expect(e.estimate?.stay).toMatchObject({ counted: "rest", atStop: true });
    }
    // One nobody closed does not follow the truck down the road.
    const old = { arrived: h(0), departed: null, lat: 35, lng: -100 };
    expect(seen(entered(), t.chunks, h(16), [old]).estimate?.stay?.atStop).toBe(false);
  });

  it("passes no guess on in the hours it offers", () => {
    // A night, a day, and an hour's lunch.
    const t = track().drive(5).park(11).drive(3).park(1);
    const e = seen(entered(), t.chunks, h(20));
    // The night is asked about, not the lunch.
    expect(e.estimate?.stay).toMatchObject({ counted: "rest", from: h(5), to: h(16) });
    expect(asEntry(e.estimate?.stay?.onDuty as never, rule.limit)).toMatchObject({
      driveMinutes: 360,
      windowMinutes: 0,
    });
    // Two nights: the later one's answer "on duty" does not count the first as rest.
    const two = track().drive(5).park(11).drive(3).park(12);
    const later = seen(entered(), two.chunks, h(31));
    expect(later.estimate?.rests).toHaveLength(2);
    expect(later.estimate?.stay).toMatchObject({ from: h(19) });
    expect(asEntry(later.estimate?.stay?.onDuty as never, rule.limit)).toMatchObject({
      driveMinutes: 180,
      windowMinutes: 0,
    });
  });

  it("does not let an answered stay run on at a dock next door", () => {
    // A night, or a lunch, then half a mile and hours of loading.
    for (const t of [
      track().drive(5).park(10.5).nudge(0.6).park(3),
      track().drive(5).park(0.75).nudge(0.6).park(9),
    ]) {
      const first = t.chunks.filter((c) => c.kind === "still" && c.west === -95).at(-1)?.to as number;
      const asked = seen(entered(), t.chunks, first + MINUTE);
      const entry = asEntry(asked.estimate?.stay?.offDuty as never, rule.limit);
      const said = entered({
        asOf: Date.parse(entry.asOf),
        status: entry.status,
        drive: entry.driveMinutes * MINUTE,
        window: entry.windowMinutes * MINUTE,
        cycle: entry.cycleMinutes * MINUTE,
        breakIn: entry.breakMinutes * MINUTE,
      });
      const now = t.chunks.at(-1)?.to as number;
      const [drive, window, cycle] = left(seen(entered(), t.chunks, now), now) as [number, number, number];
      const answered = left(seen(said, t.chunks, now), now);
      expect(answered.slice(0, 2)).toEqual([drive, window]);
      // Off duty, a lunch uses none of the cycle; nothing after it does so.
      expect((answered[2] as number) - cycle).toBeLessThanOrEqual(0.76);
    }
  });

  it("offers a rest as still going on while the truck is there, heard from or not", () => {
    const quiet = track().drive(5).park(11);
    const back = track().drive(5).park(11).silent(1).park(1);
    for (const [t, now] of [
      [quiet, h(17)],
      [back, h(18)],
    ] as const) {
      const e = seen(entered(), t.chunks, now);
      expect(e.estimate?.stay).toMatchObject({ counted: "rest", from: h(5), to: null });
      expect(asEntry(e.estimate?.stay?.offDuty as never, rule.limit)).toMatchObject({
        status: "off_duty",
        asOf: new Date(t === quiet ? h(16) : now).toISOString(),
        restingSince: new Date(h(5)).toISOString(),
      });
    }
  });

  it("offers no time parked to put right once the truck was lost for 10 hours", () => {
    const t = track().drive(2).park(1).silent(11, 3).park(1);
    const e = seen(entered(), t.chunks, h(15));
    expect(e.projection).toEqual({ usable: false, reason: "too_old" });
    expect(e.estimate?.stay).toBeNull();
  });

  it("gives the same hours once its answer is entered", () => {
    const t = track().drive(5).park(11).drive(2);
    const now = h(18);
    const e = seen(entered({ recap: [2 * HOUR, 3 * HOUR] }), t.chunks, now);
    const entry = asEntry(e.estimate?.stay?.offDuty as never, rule.limit);
    const said = entered({
      asOf: Date.parse(entry.asOf),
      status: entry.status,
      drive: entry.driveMinutes * MINUTE,
      window: entry.windowMinutes * MINUTE,
      cycle: entry.cycleMinutes * MINUTE,
      breakIn: entry.breakMinutes * MINUTE,
      restingSince: null,
      recap: entry.recapMinutes.map((m) => m * MINUTE),
    });
    const again = projectSeen(
      said,
      null,
      { chunks: t.chunks, stops: [] },
      now,
      rule,
      midnights(said.asOf - 8 * 24 * HOUR, 60, "America/Chicago"),
    );
    expect(left(again, now)).toEqual(left(e, now));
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
