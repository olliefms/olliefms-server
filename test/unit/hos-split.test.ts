import { describe, expect, it } from "vitest";
import { leaveBy, type PlanInput, type PlanResult, plan } from "../../src/hos/plan.js";
import {
  Clocks,
  CYCLES,
  HOUR,
  hoursLeft,
  MINUTE,
  midnights,
  project,
  type SplitRest,
  type Statement,
} from "../../src/hos/rules.js";

// The split sleeper berth, 49 CFR 395.1(g)(1)(ii) and (iii), against FMCSA's
// own logbook examples where one shows the case.

const ZONE = "America/Chicago";
const T0 = Date.parse("2026-11-09T06:00:00-06:00");
const days = midnights(T0 - 8 * 24 * HOUR, 60, ZONE);
const rule = CYCLES["70_8"];
const HORIZON = T0 + 30 * 24 * HOUR;
const h = (n: number) => T0 + n * HOUR;

const fresh = () => {
  const c = new Clocks(rule, days, T0);
  c.restSince = T0;
  c.idleSince = T0;
  return c;
};
// Runs a day off a log: hours of drive, duty, off (off duty) and bed (sleeper).
type Line = ["drive" | "duty" | "off" | "bed", number];
function log(lines: Line[], c = fresh().splitting()) {
  let at = T0;
  for (const [what, hours] of lines) {
    const to = at + hours * HOUR;
    if (what === "drive" || what === "duty") c.work(at, to, what === "drive");
    else c.rest(at, to, what === "bed");
    at = to;
  }
  return { drive: c.drive / HOUR, window: c.windowLeft(at) / HOUR, owes: c.owes, c, at };
}

describe("the hours a split gives back", () => {
  it("counts from the end of the first rest, leaving out the second (FMCSA example 14)", () => {
    // 3 h off, then 7 h in the berth: 4 h used of the 14 and 2.5 h of the 11.
    const first: Line[] = [
      ["duty", 0.25],
      ["drive", 4],
      ["off", 0.25],
      ["drive", 4],
      ["off", 3],
      ["duty", 1],
      ["drive", 1],
      ["duty", 0.5],
      ["drive", 1.5],
      ["bed", 7],
    ];
    expect(log(first)).toMatchObject({ drive: 8.5, window: 10 });
    // Then the 7 h are the first part, and 3 h off the second: 2.5 h within 4.5 h.
    const second: Line[] = [...first, ["duty", 0.5], ["drive", 8], ["duty", 0.5], ["drive", 0.5], ["off", 3]];
    expect(log(second)).toMatchObject({ drive: 2.5, window: 4.5 });
  });

  it("gives nothing back for 2 and 7 hours, which make 9 (example 15)", () => {
    const r = log([
      ["drive", 5],
      ["off", 2],
      ["drive", 3],
      ["bed", 7],
    ]);
    expect(r.drive).toBe(3);
    // The 7 hours are left out on their own, the later part to come; the 2 count.
    expect(r.window).toBe(4);
  });

  it("goes on from split to split (example 16)", () => {
    const r = log([
      ["drive", 4],
      ["off", 4],
      ["drive", 2.5],
      ["bed", 7],
      ["drive", 7],
      ["off", 3],
    ]);
    expect(r).toMatchObject({ drive: 4, window: 7, owes: null });
  });

  it("pairs a full rest in the berth with a later 2 hours off (FMCSA question 22)", () => {
    const night: Line[] = [
      ["drive", 1],
      ["bed", 10],
      ["drive", 5],
    ];
    expect(log([...night, ["off", 2]])).toMatchObject({ drive: 6, window: 9, owes: null });
    // Spent off duty, the full rest needs 7 hours in the berth beside it.
    const home: Line[] = [
      ["drive", 1],
      ["off", 10],
      ["drive", 5],
    ];
    expect(log([...home, ["off", 2], ["drive", 1]]).owes).toBeNull();
    expect(log([...home, ["bed", 7]])).toMatchObject({ drive: 6, window: 9, owes: null });
  });

  it("pauses the window for a first part, and says what is owed once that is used", () => {
    const early = log([
      ["drive", 4],
      ["off", 3],
      ["duty", 6],
    ]);
    expect(early).toMatchObject({ window: 4, owes: null });
    const used = log([
      ["drive", 4],
      ["off", 3],
      ["duty", 6],
      ["drive", 2],
    ]);
    expect(used).toMatchObject({ window: 2, owes: { length: 7 * HOUR, berth: true } });
    // The berth part can come first: with no full rest known before it, 3 h are owed.
    const c = Clocks.from(entered({ window: 8 * HOUR }), rule, days).splitting();
    const berth = log(
      [
        ["duty", 6],
        ["bed", 7],
        ["drive", 3],
      ],
      c,
    );
    expect(berth).toMatchObject({ window: -1, owes: { length: 3 * HOUR, berth: false } });
  });

  it("needs one part in the berth, and 2 hours at least in the other", () => {
    expect(
      log([
        ["drive", 4],
        ["off", 3],
        ["drive", 3],
        ["off", 7],
      ]).drive,
    ).toBe(4);
    expect(
      log([
        ["drive", 4],
        ["off", 1.5],
        ["drive", 3],
        ["bed", 9],
      ]).drive,
    ).toBe(4);
  });

  it("gives nothing back without a split", () => {
    const c = fresh();
    const r = log(
      [
        ["drive", 4],
        ["off", 3],
        ["drive", 3],
        ["bed", 7],
      ],
      c,
    );
    expect(r).toMatchObject({ drive: 4, window: -3 });
  });
});

const entered = (over: Partial<Statement> = {}): Statement => ({
  asOf: T0,
  status: "on_duty",
  drive: 5 * HOUR,
  window: 3 * HOUR,
  cycle: 50 * HOUR,
  breakIn: 8 * HOUR,
  restingSince: null,
  recap: [],
  split: null,
  ...over,
});
const part = (over: Partial<SplitRest> = {}): SplitRest => ({
  endedAt: h(-3),
  length: 3 * HOUR,
  berth: false,
  driven: 2 * HOUR,
  counted: false,
  ...over,
});

describe("a split entered with the hours", () => {
  const now = (n: number, s: Partial<Statement>) => {
    const p = project(entered(s), null, h(n), rule, days);
    if (!p.usable) throw new Error(p.reason);
    return hoursLeft(p.clocks, h(n));
  };
  const asleep = { status: "sleeper" as const, split: part() };

  it("is finished by the rest under way", () => {
    expect(now(6.5, asleep)).toMatchObject({ drive: 5 * HOUR, window: 0 });
    // 3 h since the first part, 2 of them driving.
    expect(now(7, asleep)).toMatchObject({ drive: 9 * HOUR, window: 11 * HOUR });
    expect(now(10, asleep)).toMatchObject({ drive: 11 * HOUR, window: 14 * HOUR });
    // Off duty is not the berth.
    expect(now(7, { ...asleep, status: "off_duty" }).drive).toBe(5 * HOUR);
  });

  it("takes the driving since the first part at its most when it was not entered", () => {
    expect(now(7, { ...asleep, split: part({ driven: null }) }).drive).toBe(8 * HOUR);
  });

  it("gives the first part back only when the window entered counts it", () => {
    expect(now(0, { split: part() }).window).toBe(3 * HOUR);
    expect(now(0, { split: part({ counted: true }) }).window).toBe(6 * HOUR);
  });
});

// Found in review: each of these once planned driving past a limit.
describe("a split entered, then not taken", () => {
  const clocks = (over: Partial<Statement>) => {
    const p = project(entered({ drive: 7 * HOUR, ...over }), null, T0, rule, days);
    if (!p.usable) throw new Error(p.reason);
    return p.clocks;
  };
  const counted = part({ endedAt: h(-5), driven: null, counted: true });

  it("gives nothing back in a plan of full rests", () => {
    const stops = [stop(250), stop(300)];
    const of = (split: SplitRest | null) =>
      shape(plan(input({ crew: [clocks({ window: 2 * HOUR, split })], stops, split: false }), HORIZON));
    expect(of(counted)).toEqual(of(null));
    // Nor does a wait, the day after.
    const rested = clocks({
      status: "off_duty",
      restingSince: h(-10),
      split: { ...counted, endedAt: h(-12) },
    });
    const day = [stop(250, { opens: h(8.5), service: 3 * HOUR }), stop(500)];
    const r = plan(input({ crew: [rested], stops: day, split: false }), HORIZON);
    expect(shape(r).slice(0, 5)).toEqual(["drive 5", "wait 3.5", "service 3", "drive 2.5", "rest 10"]);
    expect(rested.midSplit).toBe(false);
  });

  it("gives nothing back to a window shown as 0, which may have shut long ago", () => {
    const r = plan(input({ crew: [clocks({ window: 0, split: counted })], stops: [stop(150)] }), HORIZON);
    expect(shape(r)[0]).toBe("split_rest 7");
  });

  it("still owes the berth when the full rest is off duty", () => {
    const crew = [clocks({ window: 3 * HOUR, split: part({ endedAt: h(-5) }) })];
    const stops = [stop(50), stop(400)];
    expect(plan(input({ crew, stops, split: false }), HORIZON).crew[0]?.owes).toEqual({
      length: 7 * HOUR,
      berth: true,
    });
  });
});

const stop = (miles: number, over: Partial<PlanInput["stops"][number]> = {}) => ({
  miles,
  service: 0,
  opens: null,
  due: null,
  ...over,
});
const input = (over: Partial<PlanInput> = {}): PlanInput => ({
  startAt: T0,
  crew: [fresh()],
  stops: [stop(100)],
  mph: 50,
  preTrip: 0,
  split: true,
  ...over,
});
const shape = (r: PlanResult) => r.events.map((e) => `${e.type} ${(e.to - e.from) / HOUR}`);
const late = (r: PlanResult) => r.stops.reduce((sum, s) => sum + s.lateBy, 0);

describe("planning with a split", () => {
  it("rests at the dock and in the berth where 10 hours would be late", () => {
    // 5 h to a dock that opens at hour 8, 1 h there, and 9 h more by hour 25.5.
    const stops = [stop(250, { opens: h(8), service: HOUR }), stop(450, { due: h(25.5) })];
    const whole = plan(input({ stops, split: false }), HORIZON);
    expect(shape(whole)).toEqual(["drive 5", "wait 3", "service 1", "drive 5", "rest 10", "drive 4"]);
    expect(late(whole)).toBe(2.5 * HOUR);
    const r = plan(input({ stops }), HORIZON);
    expect(late(r)).toBe(0);
    expect(shape(r)).toEqual(["drive 5", "wait 3", "service 1", "drive 6", "split_rest 7", "drive 3"]);
  });

  it("finishes a split already begun", () => {
    const p = project(entered({ status: "sleeper", split: part() }), null, h(4), rule, days);
    if (!p.usable) throw new Error(p.reason);
    const r = plan(input({ startAt: h(4), crew: [p.clocks], stops: [stop(400)] }), HORIZON);
    expect(shape(r)).toEqual(["split_rest 3", "drive 8"]);
  });

  it("inspects the truck after the long part", () => {
    const stops = [stop(250, { opens: h(8), service: HOUR }), stop(450)];
    const r = plan(input({ stops, preTrip: 15 * MINUTE }), HORIZON);
    const i = r.events.findIndex((e) => e.type === "split_rest");
    expect(r.events[i + 1]?.type).toBe("pre_trip");
  });

  it("keeps to full rests when a split gains nothing", () => {
    expect(shape(plan(input({ stops: [stop(100)] }), HORIZON))).toEqual(["drive 2"]);
  });

  it("is never later than full rests, even where pausing the window would be", () => {
    const crew = [Clocks.from(entered({ drive: 11 * HOUR, window: 11 * HOUR }), rule, days)];
    const stops = [
      stop(206, { opens: h(13.95), due: h(13.95) }),
      stop(517, { service: 2 * HOUR, due: h(15.23) }),
    ];
    const of = (split: boolean) => late(plan(input({ crew, stops, split, preTrip: 15 * MINUTE }), HORIZON));
    expect(of(true)).toBeLessThanOrEqual(of(false));
  });

  it("does not find a late start that owes a rest the plan does not", () => {
    const crew = [Clocks.from(entered({ status: "sleeper", drive: 8 * HOUR, window: 8 * HOUR }), rule, days)];
    const given = { crew, stops: [stop(300, { due: h(9) })] };
    const now = plan(input(given), HORIZON);
    expect(now.crew[0]?.owes).toBeNull();
    const r = leaveBy(
      input({ ...given, ...(now.choices ? { choices: now.choices } : { split: false }) }),
      HORIZON,
    );
    expect(r?.crew[0]?.owes).toBeNull();
  });

  it("finds a late start with the split it found", () => {
    const stops = [stop(250, { opens: h(8), service: HOUR }), stop(450, { due: h(25.5) })];
    const found = plan(input({ stops }), HORIZON);
    const r = leaveBy(input({ stops, ...(found.choices ? { choices: found.choices } : {}) }), HORIZON);
    expect(r && late(r)).toBe(0);
  });
});

// Whether each moment of driving is legal, worked out from the finished
// timeline by the regulation's words alone, without the planner's clocks. Off
// duty is all spent in the berth here.
function illegal(r: PlanResult): string | null {
  type Span = { from: number; to: number };
  const rests: Span[] = [];
  const drives: Span[] = [];
  for (const e of r.events) {
    const last = rests.at(-1);
    if (e.driver === null) {
      if (last && last.to === e.from) last.to = e.to;
      else rests.push({ from: e.from, to: e.to });
    } else if (e.type === "drive") drives.push({ from: e.from, to: e.to });
  }
  const long = (s: Span) => s.to - s.from;
  const TINY = 2;
  const pair = (a: Span, b: Span) =>
    Math.min(long(a), long(b)) >= 2 * HOUR - TINY &&
    Math.max(long(a), long(b)) >= 7 * HOUR - TINY &&
    long(a) + long(b) >= 10 * HOUR - TINY;
  const day: Span = { from: T0 - 10 * HOUR, to: T0 };
  const all = [day, ...rests];
  const drivenIn = (from: number, to: number) =>
    drives.reduce((sum, d) => sum + Math.max(0, Math.min(d.to, to) - Math.max(d.from, from)), 0);
  const fits = (from: number, to: number, out: number) =>
    drivenIn(from, to) <= 11 * HOUR + TINY && to - from - out <= 14 * HOUR + TINY;
  for (const d of drives) {
    const legal = all.some((a) => {
      if (a.to > d.from) return false;
      const between = all.filter((b) => b.from >= a.to && b.to <= d.from);
      // After a pair: from the end of its first rest, without its second.
      if (between.some((b) => pair(a, b) && fits(a.to, d.to, long(b)))) return true;
      if (long(a) < 10 * HOUR - TINY) return false;
      if (fits(a.to, d.to, 0)) return true;
      // Before it: from a full rest, without a first part whose second follows
      // (or is still owed when the plan ends).
      return between.some(
        (b) =>
          long(b) >= 2 * HOUR - TINY &&
          fits(a.to, d.to, long(b)) &&
          (all.some((c) => c.from >= d.to && pair(b, c)) || r.crew[0]?.owes),
      );
    });
    if (!legal) return `${(d.from - T0) / HOUR} to ${(d.to - T0) / HOUR} in ${shape(r).join(", ")}`;
  }
  return null;
}

it("never drives past a limit, and is never worse than full rests, whatever the stops", () => {
  let seed = 11;
  const rnd = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  let better = 0;
  let split = 0;
  for (let n = 0; n < 250; n++) {
    let due = T0;
    const stops = Array.from({ length: 1 + Math.floor(rnd() * 5) }, () => {
      due += rnd() * 24 * HOUR;
      return stop(rnd() * 700, { service: rnd() * 5 * HOUR, opens: rnd() < 0.6 ? due : null, due });
    });
    // Every rest is in the berth, the one before the start too.
    const crew = [fresh()];
    crew[0]?.rest(T0 - 10 * HOUR, T0, true);
    const given = { stops, crew, preTrip: 15 * MINUTE };
    const whole = plan(input({ ...given, split: false }), HORIZON);
    const r = plan(input(given), HORIZON);
    expect(illegal(r)).toBeNull();
    expect(late(r)).toBeLessThanOrEqual(late(whole) + 1000);
    if (late(r) < late(whole) - 1000) better++;
    if (r.events.some((e) => e.type === "split_rest")) split++;
  }
  // The search does find them.
  expect(better).toBeGreaterThan(20);
  expect(split).toBeGreaterThan(20);
});
