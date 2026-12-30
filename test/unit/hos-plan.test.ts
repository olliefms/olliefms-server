import { describe, expect, it } from "vitest";
import { leaveBy, type PlanInput, PlanTooLong, plan } from "../../src/hos/plan.js";
import {
  Clocks,
  CYCLES,
  HOUR,
  hoursLeft,
  MINUTE,
  midnights,
  project,
  type Statement,
} from "../../src/hos/rules.js";

const ZONE = "America/Chicago";
// Monday 6 am Central.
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
const entered = (over: Partial<Statement> = {}): Statement => ({
  asOf: T0,
  status: "on_duty",
  drive: 11 * HOUR,
  window: 14 * HOUR,
  cycle: 70 * HOUR,
  breakIn: 8 * HOUR,
  restingSince: null,
  recap: [],
  split: null,
  ...over,
});
const from = (over: Partial<Statement> = {}) => Clocks.from(entered(over), rule, days);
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
  ...over,
});
const shape = (r: { events: Array<{ type: string; from: number; to: number }> }) =>
  r.events.map((e) => `${e.type} ${(e.to - e.from) / HOUR}`);

describe("the daily limits", () => {
  it("takes a 30-minute break after 8 hours of driving", () => {
    const r = plan(input({ stops: [stop(500)] }), HORIZON);
    expect(shape(r)).toEqual(["drive 8", "break 0.5", "drive 2"]);
    expect(r.stops[0]?.arrive).toBe(h(10.5));
    expect(r.stops[0]?.left[0]).toMatchObject({
      drive: 1 * HOUR,
      window: 3.5 * HOUR,
      cycle: 60 * HOUR,
      breakIn: 6 * HOUR,
      drivable: 1 * HOUR,
    });
  });

  it("rests 10 hours after 11 hours of driving", () => {
    const r = plan(input({ stops: [stop(700)] }), HORIZON);
    expect(shape(r)).toEqual(["drive 8", "break 0.5", "drive 3", "rest 10", "drive 3"]);
    expect(r.stops[0]?.arrive).toBe(h(24.5));
  });

  it("stops driving at the end of the 14-hour window, but not work", () => {
    // 2 h drive, 11 h at the dock, 1 h left of the window.
    const r = plan(input({ stops: [stop(100, { service: 11 * HOUR }), stop(100)] }), HORIZON);
    expect(shape(r)).toEqual(["drive 2", "service 11", "drive 1", "rest 10", "drive 1"]);
    const long = plan(input({ stops: [stop(100, { service: 13 * HOUR }), stop(100)] }), HORIZON);
    expect(shape(long)).toEqual(["drive 2", "service 13", "rest 10", "drive 2"]);
  });

  it("counts half an hour at a stop as the break, and waiting never pauses the window", () => {
    const r = plan(
      input({ stops: [stop(350, { service: 0.5 * HOUR }), stop(200, { opens: h(13), service: HOUR })] }),
      HORIZON,
    );
    expect(shape(r)).toEqual(["drive 7", "service 0.5", "drive 4", "wait 1.5", "service 1"]);
    expect(r.left[0]?.window).toBe(0);
  });

  it("counts a wait of 10 hours as the daily rest", () => {
    const r = plan(input({ stops: [stop(400, { opens: h(20) }), stop(400)], preTrip: 15 * MINUTE }), HORIZON);
    expect(shape(r)).toEqual(["pre_trip 0.25", "drive 8", "wait 11.75", "pre_trip 0.25", "drive 8"]);
  });

  it("says when a full rest is owed an inspection before the next trip", () => {
    const waits = plan(input({ stops: [stop(100, { opens: h(20) })], preTrip: 15 * MINUTE }), HORIZON);
    expect(waits.inspect).toBe(true);
    expect(plan(input({ preTrip: 15 * MINUTE }), HORIZON).inspect).toBe(false);
  });

  it("does not start a stretch too short to be worth it", () => {
    const r = plan(input({ crew: [from({ drive: 10 * MINUTE })] }), HORIZON);
    expect(shape(r)).toEqual(["rest 10", "drive 2"]);
    // Unless it reaches the stop.
    const near = plan(input({ crew: [from({ drive: 10 * MINUTE })], stops: [stop(5)] }), HORIZON);
    expect(near.stops[0]?.arrive).toBe(T0 + 6 * MINUTE);
  });

  it("finishes a rest already begun", () => {
    const c = from({ status: "sleeper", restingSince: T0 - 7 * HOUR, drive: 0, window: 0, cycle: 40 * HOUR });
    const r = plan(input({ crew: [c] }), HORIZON);
    expect(shape(r)).toEqual(["rest 3", "drive 2"]);
  });
});

describe("the 60 and 70 hours", () => {
  it("restarts with 34 hours when nothing is known to come back", () => {
    const r = plan(input({ crew: [from({ cycle: 1 * HOUR })] }), HORIZON);
    expect(shape(r)).toEqual(["drive 1", "restart 34", "drive 1"]);
    expect(r.cycle).toBe("restart");
    expect(r.left[0]?.cycle).toBe(69 * HOUR);
  });

  it("waits for hours to come back at midnight when that is sooner", () => {
    const r = plan(input({ crew: [from({ cycle: 1 * HOUR, recap: [8 * HOUR] })] }), HORIZON);
    // Midnight is 18 h after 6 am.
    expect(shape(r)).toEqual(["drive 1", "recap 17", "drive 1"]);
    expect(r.cycle).toBe("recap");
  });

  it("restarts instead when the hours coming back are too few for the run", () => {
    const crew = [from({ cycle: 0, recap: [HOUR, HOUR, HOUR, HOUR, HOUR, HOUR, HOUR] })];
    const r = plan(input({ crew, stops: [stop(500)] }), HORIZON);
    expect(r.cycle).toBe("restart");
  });

  it("gives back planned work eight days later", () => {
    const c = fresh();
    c.work(T0, T0 + 5 * HOUR, false);
    expect(c.cycle).toBe(65 * HOUR);
    const start = days.findIndex((d) => d > T0) - 1;
    expect(c.cycleAt((days[start + 8] as number) - 1)).toBe(65 * HOUR);
    expect(c.cycleAt(days[start + 8] as number)).toBe(70 * HOUR);
  });

  it("starts days at local midnight across a clock change", () => {
    const d = midnights(Date.parse("2026-11-01T03:00:00Z"), 4, ZONE);
    expect(d.map((x) => new Date(x).toISOString())).toEqual([
      "2026-10-31T05:00:00.000Z",
      "2026-11-01T05:00:00.000Z",
      "2026-11-02T06:00:00.000Z",
      "2026-11-03T06:00:00.000Z",
    ]);
  });
});

describe("a team", () => {
  it("drives on one while the other rests in the sleeper", () => {
    const run = (crew: Clocks[]) => plan(input({ crew, stops: [stop(1000)] }), HORIZON);
    const team = run([fresh(), fresh()]);
    // At hour 16 the first driver's window has shut and the second is due a
    // break; at 19.5 the first has rested 11.5 h.
    expect(team.events.map((e) => `${e.type} ${(e.to - e.from) / HOUR} ${e.driver}`)).toEqual([
      "drive 8 0",
      "drive 8 1",
      "break 0.5 null",
      "drive 3 1",
      "drive 1 0",
    ]);
    expect(run([fresh()]).stops[0]?.arrive).toBe(h(31));
  });
});

describe("hours entered, moved forward to now", () => {
  const now = (n: number, s: Partial<Statement>, activity: Parameters<typeof project>[1] = null) =>
    project(entered(s), activity, h(n), rule, days);

  it("counts a driver on duty as driving ever since, until 14 hours", () => {
    const p = now(3, {});
    expect(p.usable && hoursLeft(p.clocks, h(3))).toMatchObject({ drive: 8 * HOUR, window: 11 * HOUR });
    expect(now(14.5, {})).toEqual({ usable: false, reason: "too_old" });
  });

  it("does not let a few seconds cost a break at the end of a run that just fits", () => {
    const p = project(entered({ breakIn: 2 * HOUR }), null, h(0) + 40_000, rule, days);
    expect(p.usable && hoursLeft(p.clocks, h(0) + 40_000).breakIn).toBe(2 * HOUR);
  });

  it("counts a driver at rest as resting ever since, until a stop says otherwise", () => {
    const rest = { status: "off_duty" as const, drive: 2 * HOUR, window: 3 * HOUR, cycle: 20 * HOUR };
    const nine = now(9, rest);
    expect(nine.usable && hoursLeft(nine.clocks, h(9))).toMatchObject({ drive: 2 * HOUR, window: 0 });
    const ten = now(10, rest);
    expect(ten.usable && hoursLeft(ten.clocks, h(10))).toMatchObject({ drive: 11 * HOUR, cycle: 20 * HOUR });
    const restart = now(34, rest);
    expect(restart.usable && hoursLeft(restart.clocks, h(34)).cycle).toBe(70 * HOUR);
    const left = now(14, rest, { at: h(12), departed: true });
    expect(left.usable && hoursLeft(left.clocks, h(14))).toMatchObject({
      drive: 9 * HOUR,
      window: 12 * HOUR,
    });
    expect(now(14, rest, { at: h(12), departed: false })).toEqual({ usable: false, reason: "moved_since" });
    expect(now(24 * 8, rest)).toEqual({ usable: false, reason: "too_old" });
    // Minutes after the rest was entered: an arrival may be the parking itself, a departure ends it.
    const soon = h(0) + 12 * MINUTE;
    const parked = now(7, rest, { at: soon, departed: false });
    expect(parked.usable && parked.assumedWorkedSince).toBeNull();
    const gone = now(1, rest, { at: soon, departed: true });
    expect(gone.usable && gone.assumedWorkedSince).toBe(soon);
    expect(now(24 * 20, rest, { at: h(24 * 20 - 2), departed: true })).toEqual({
      usable: false,
      reason: "too_old",
    });
  });

  it("takes the break as due at the worst when it was not entered", () => {
    expect(from({ drive: 5 * HOUR, breakIn: null }).breakIn).toBe(2 * HOUR);
    expect(from({ drive: 1 * HOUR, breakIn: null }).breakIn).toBe(0);
  });
});

describe("the latest start", () => {
  it("is the last one that makes every appointment", () => {
    // 2 h to a pickup due at hour 20, then 8 h to a delivery due at hour 40.
    const stops = [stop(100, { opens: h(20), due: h(20), service: HOUR }), stop(400, { due: h(40) })];
    const r = leaveBy(input({ stops }), HORIZON);
    expect(r?.startAt).toBe(h(18));
    expect(r?.stops.map((s) => s.lateBy)).toEqual([0, 0]);
  });

  it("allows for a rest on the way", () => {
    // 14 h of driving: 11, a break and a 10-hour rest on the way, 24.5 h in all.
    const r = leaveBy(input({ stops: [stop(700, { due: h(48) })] }), HORIZON);
    expect(r?.startAt).toBe(h(23.5));
  });

  it("is null when nothing is due or it is late already", () => {
    expect(leaveBy(input(), HORIZON)).toBeNull();
    expect(leaveBy(input({ stops: [stop(700, { due: h(10) })] }), HORIZON)).toBeNull();
  });

  it("is late only past a stop's grace, but still aims for the appointment", () => {
    const loose = (grace: number) => input({ stops: [stop(100, { due: h(1), grace })] });
    expect(plan(loose(HOUR), HORIZON).stops[0]?.lateBy).toBe(0);
    expect(plan(loose(HOUR - MINUTE), HORIZON).stops[0]?.lateBy).toBe(HOUR);
    const strict = leaveBy(input({ stops: [stop(100, { due: h(10) })] }), HORIZON);
    const eased = leaveBy(input({ stops: [stop(100, { due: h(10), grace: 5 * HOUR })] }), HORIZON);
    expect(eased?.startAt).toBe(strict?.startAt);
    // Of two answers to a used-up cycle, the one that makes the appointment.
    const cycle = (grace: number) =>
      input({
        crew: [from({ cycle: 3 * HOUR, recap: Array(8).fill(4 * HOUR) })],
        stops: [stop(200, { due: h(24), grace }), stop(500)],
      });
    expect(plan(cycle(24 * HOUR), HORIZON).stops[0]?.arrive).toBe(plan(cycle(0), HORIZON).stops[0]?.arrive);
    // Within the grace, but the gate is shut until after it.
    const opensAt = (n: number) => () => ({ start: h(n), end: h(n + 8) });
    const shut = (n: number) =>
      plan(input({ stops: [stop(100, { due: h(1), grace: 2 * HOUR, hours: opensAt(n) })] }), HORIZON);
    expect(shut(20).stops[0]?.lateBy).toBe(HOUR);
    expect(shut(2.5).stops[0]?.lateBy).toBe(0);
  });
});

it("gives up on a run longer than the days given", () => {
  expect(() => plan(input({ stops: [stop(5000)] }), T0 + 24 * HOUR)).toThrow(PlanTooLong);
});

it("never plans past a limit, whatever the stops", () => {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
  for (let n = 0; n < 300; n++) {
    const crew = Array.from({ length: rnd() < 0.3 ? 2 : 1 }, () =>
      from({
        drive: Math.round(rnd() * 660) * MINUTE,
        window: Math.round(rnd() * 840) * MINUTE,
        cycle: Math.round(rnd() * 4200) * MINUTE,
        breakIn: Math.round(rnd() * 480) * MINUTE,
        recap: Array.from({ length: Math.floor(rnd() * 8) }, () => Math.round(rnd() * 600) * MINUTE),
      }),
    );
    let due = T0;
    const stops = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => {
      due += rnd() * 30 * HOUR;
      return stop(rnd() * 900, { service: rnd() * 6 * HOUR, opens: rnd() < 0.5 ? due : null, due });
    });
    const r = plan(input({ crew, stops, preTrip: 15 * MINUTE }), HORIZON);
    // Replayed on fresh copies of the clocks, no stretch of driving starts or
    // ends beyond any limit.
    const replay = crew.map((c) => c.copy());
    let at = T0;
    for (const e of r.events) {
      expect(e.from).toBe(at);
      at = e.to;
      // A stretch over midnight may use hours that came back then.
      const cuts = [e.from, ...days.filter((d) => d > e.from && d < e.to), e.to];
      for (let i = 1; i < cuts.length; i++) {
        const [a, b] = [cuts[i - 1] as number, cuts[i] as number];
        replay.forEach((c, who) => {
          if (who === e.driver) c.work(a, b, e.type === "drive");
          else c.rest(a, b);
          if (who === e.driver && e.type === "drive") {
            expect(Math.min(c.drive, c.breakIn, c.windowLeft(b))).toBeGreaterThanOrEqual(-1);
            if (!days.includes(b)) expect(c.cycle).toBeGreaterThanOrEqual(-1);
          }
        });
      }
    }
    expect(r.finishAt).toBe(at);
  }
});

describe("a place that closes", () => {
  // Open 8 to 16 hours into the plan, and the same hours each day after.
  const hours = (at: number) => {
    const day = Math.max(0, Math.floor((at - h(16)) / (24 * HOUR)) + 1);
    return { start: h(8 + 24 * day), end: h(16 + 24 * day) };
  };

  it("waits for it to open with nothing booked, and the wait rests the driver", () => {
    const r = plan(input({ stops: [stop(900, { hours, service: HOUR }), stop(100)] }), HORIZON);
    // 8 h, break, 3 h, 10 h rest, 7 h: there at 28.5 h, open at 32 h.
    expect(r.stops[0]).toMatchObject({ arrive: h(28.5), begin: h(32), depart: h(33) });
    const late = plan(input({ stops: [stop(100, { hours, service: HOUR })], startAt: T0 }), HORIZON);
    expect(shape(late)).toEqual(["drive 2", "wait 6", "service 1"]);
  });

  it("serves a set time made as booked, and one missed after closing the next day", () => {
    const booked = { hours, opens: h(4), due: h(4), service: HOUR };
    expect(plan(input({ stops: [stop(100, booked)] }), HORIZON).stops[0]).toMatchObject({
      begin: h(4),
      lateBy: 0,
    });
    const missed = { ...booked, opens: h(15), due: h(15) };
    expect(plan(input({ stops: [stop(750, missed)] }), HORIZON).stops[0]).toMatchObject({
      lateBy: 10.5 * HOUR,
    });
    const gate = plan(input({ startAt: h(15), crew: [fresh()], stops: [stop(100, missed)] }), HORIZON);
    expect(gate.stops[0]).toMatchObject({ arrive: h(17), begin: h(32), lateBy: 2 * HOUR });
  });

  it("is too long when it never opens again", () => {
    expect(() => plan(input({ stops: [stop(100, { hours: () => null })] }), HORIZON)).toThrow(PlanTooLong);
  });
});
