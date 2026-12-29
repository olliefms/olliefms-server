import { describe, expect, it } from "vitest";
import { reviewFrom } from "../../src/bonuses/results.js";
import {
  type BonusRules,
  type DriverFacts,
  type Employee,
  eventsOf,
  faultsOf,
  payPeriodsIn,
  periodAt,
  periodName,
  periodsIn,
  rulesOn,
  type SafetyFact,
  score,
  type TripFact,
  yearsLater,
} from "../../src/bonuses/rules.js";

// Driver bonuses: what a driver's record comes to under a program's rules
// (docs/design/bonuses.md).

const NOV = { from: "2026-11-01", to: "2026-11-30" };
const ANN: Employee = {
  id: "ann",
  name: "Ann",
  classification: "company",
  fleetId: null,
  payPlanId: null,
  hiredOn: "2024-02-29",
  terminatedOn: null,
  archivedOn: null,
};
const rules = (r: Partial<BonusRules> = {}): BonusRules => ({
  who: {
    classifications: ["company"],
    driverIds: null,
    fleetIds: null,
    payPlanIds: null,
    minDaysEmployed: null,
  },
  musts: [],
  base: null,
  extras: [],
  maxAmount: null,
  graceMinutes: 15,
  paperworkHours: 24,
  event: null,
  ...r,
});
let n = 0;
const trip = (t: Partial<TripFact> = {}): TripFact => ({
  id: `t${++n}`,
  number: `TR-${n}`,
  day: "2026-11-10",
  open: false,
  miles: 1000,
  loads: 1,
  pay: 600,
  inspected: true,
  stops: [],
  papers: [],
  ...t,
});
const stop = (lateMinutes: number, excused: string | null = null) => ({
  id: `s${++n}`,
  name: "Dock",
  lateMinutes,
  excused,
});
const paper = (hours: number | null, since = 1000, excused: string | null = null) => ({
  stopId: `s${++n}`,
  name: "Dock",
  hours,
  since,
  excused,
});
const kept = (s: Partial<SafetyFact>): SafetyFact => ({
  id: `r${++n}`,
  kind: "accident",
  day: "2026-11-12",
  finding: null,
  level: null,
  ...s,
});
const facts = (f: Partial<DriverFacts> = {}): DriverFacts => ({
  trips: [trip()],
  safety: [],
  measures: [],
  ...f,
});
type Given = Partial<Omit<BonusRules, "musts">> & {
  musts?: Array<{ measure: BonusRules["musts"][number]["measure"]; goal: number; days?: number | null }>;
};
const given = ({ musts = [], ...r }: Given) =>
  rules({ ...r, musts: musts.map((m) => ({ days: null, ...m })) });
const run = (r: Given, f: Partial<DriverFacts> = {}, d = ANN, span = NOV) =>
  score(given(r), facts(f), d, span);

describe("what a bonus pays", () => {
  it("pays by the mile, a set amount or a percent of trip pay", () => {
    const trips = [trip({ miles: 1234.5, pay: 700.1 }), trip({ miles: 765.5, pay: 299.9 })];
    expect(run({ base: { basis: "per_mile", rate: 0.0325 } }, { trips }).amount).toBe(65);
    expect(run({ base: { basis: "amount", rate: 250 } }, { trips }).amount).toBe(250);
    expect(run({ base: { basis: "percent", rate: 2.5 } }, { trips }).amount).toBe(25);
  });

  it("rounds half a cent up", () => {
    const base = { basis: "per_mile", rate: 0.015 } as const;
    expect(run({ base }, { trips: [trip({ miles: 513 })] }).amount).toBe(7.7);
  });

  it("pays nothing when a must is missed, and never more than its most", () => {
    const base = { basis: "amount", rate: 500 } as const;
    expect(run({ base, musts: [{ measure: "miles", goal: 1001 }] })).toMatchObject({
      amount: 0,
      base: null,
      musts: [{ met: false }],
    });
    expect(run({ base, musts: [{ measure: "miles", goal: 1000 }], maxAmount: 300 })).toMatchObject({
      amount: 300,
      capped: true,
    });
  });

  it("pays each extra by itself at the best step reached", () => {
    const extras: BonusRules["extras"] = [
      {
        measure: "miles",
        basis: "per_mile",
        steps: [
          { goal: 2000, rate: 0.03 },
          { goal: 500, rate: 0.01 },
          { goal: 1000, rate: 0.02 },
        ],
      },
      {
        measure: "idle_percent",
        basis: "amount",
        steps: [
          { goal: 20, rate: 25 },
          { goal: 10, rate: 75 },
        ],
      },
    ];
    const measures = [{ month: "2026-11-01", measure: "idle_percent" as const, value: 14 }];
    const r = run({ extras }, { measures });
    expect(r.amount).toBe(45);
    expect(r.extras[0]).toMatchObject({ goal: 1000, next: { goal: 2000, rate: 0.03 } });
    expect(r.extras[1]).toMatchObject({ goal: 20, next: { goal: 10, rate: 75 } });
  });

  it("pays nothing for a period with no trip", () => {
    expect(run({ base: { basis: "amount", rate: 100 } }, { trips: [] })).toMatchObject({
      amount: 0,
      noTrips: true,
    });
  });
});

describe("what counts", () => {
  const goal = (measure: "on_time_percent" | "paperwork_percent", g: number) => ({
    base: { basis: "amount", rate: 100 } as const,
    musts: [{ measure, goal: g }],
  });

  it("is late past the grace, and an excused stop is left out whole", () => {
    const trips = [trip({ stops: [stop(0), stop(15), stop(16), stop(300, "Shipper's lock was broken")] })];
    const r = run(goal("on_time_percent", 66), { trips });
    expect(r.amount).toBe(100);
    expect(r.measured[0]).toMatchObject({ value: 66.66, good: 2, of: 3 });
    expect(r.measured[0]?.against).toHaveLength(1);
    expect(r.measured[0]?.excused[0]).toMatchObject({ late: 300, excused: "Shipper's lock was broken" });
    expect(run(goal("on_time_percent", 66.67), { trips }).amount).toBe(0);
  });

  it("waits for paperwork while there is time for it", () => {
    const late = [trip({ papers: [paper(2), paper(30), paper(null)] })];
    expect(run(goal("paperwork_percent", 90), { trips: late }).measured[0]).toMatchObject({ good: 1, of: 3 });
    const open = run(goal("paperwork_percent", 90), {
      trips: [trip({ papers: [paper(2), paper(null, 5)] })],
    });
    expect(open).toMatchObject({ amount: null, soFar: 100, waiting: [{ for: "paperwork" }] });
  });

  it("holds nothing against a driver that could not be measured", () => {
    const r = run(goal("on_time_percent", 98));
    expect(r).toMatchObject({ amount: 100, measured: [{ value: null, of: 0 }] });
    const extra = run({
      extras: [{ measure: "on_time_percent", basis: "amount", steps: [{ goal: 90, rate: 50 }] }],
    });
    expect(extra.amount).toBe(0);
  });

  it("counts an accident only once it is judged preventable", () => {
    const r = {
      base: { basis: "amount", rate: 300 } as const,
      musts: [{ measure: "preventable_accidents" as const, goal: 0 }],
    };
    expect(run(r, { safety: [kept({ finding: "not_preventable" })] }).amount).toBe(300);
    expect(run(r, { safety: [kept({ finding: "preventable" })] }).amount).toBe(0);
    expect(run(r, { safety: [kept({})] })).toMatchObject({ amount: null, waiting: [{ for: "finding" }] });
    // Another still open changes nothing once one is lost for good.
    expect(run(r, { safety: [kept({ finding: "preventable" }), kept({})] })).toMatchObject({
      amount: 0,
      waiting: [],
    });
  });

  it("waits for a trip not closed, but not for a goal already reached", () => {
    const trips = [trip(), trip({ open: true, miles: null })];
    expect(run({ base: { basis: "per_mile", rate: 0.05 } }, { trips })).toMatchObject({
      amount: null,
      soFar: 50,
      waiting: [{ for: "trip_open" }],
    });
    const reached = {
      base: { basis: "amount", rate: 80 } as const,
      musts: [{ measure: "miles" as const, goal: 900 }],
    };
    expect(run(reached, { trips }).amount).toBe(80);
    expect(
      run({ base: { basis: "percent", rate: 1 } }, { trips: [trip({ pay: null })] }).waiting,
    ).toMatchObject([{ for: "trip_pay" }]);
  });

  it("weighs monthly figures by miles, and asks for those of a month driven", () => {
    const Q4 = { from: "2026-10-01", to: "2026-12-31" };
    const trips = [trip({ day: "2026-10-05", miles: 3000 }), trip({ day: "2026-11-05", miles: 1000 })];
    const mpg = (list: Array<[string, number]>) =>
      run(
        { extras: [{ measure: "fuel_mpg", basis: "amount", steps: [{ goal: 7, rate: 100 }] }] },
        { trips, measures: list.map(([month, value]) => ({ month, measure: "fuel_mpg" as const, value })) },
        ANN,
        Q4,
      );
    // 4000 miles on 375 + 200 gallons; December had none, so nothing is missing.
    expect(
      mpg([
        ["2026-10-01", 8],
        ["2026-11-01", 5],
      ]),
    ).toMatchObject({ amount: 0, measured: [{ value: 6.95 }] });
    expect(mpg([["2026-10-01", 8]])).toMatchObject({
      amount: null,
      waiting: [{ for: "measure", measure: "fuel_mpg", month: "2026-11-01" }],
    });
  });

  it("asks for a hire date when the program needs days employed", () => {
    const who = {
      classifications: null,
      driverIds: null,
      fleetIds: null,
      payPlanIds: null,
      minDaysEmployed: 90,
    };
    expect(run({ who, base: { basis: "amount", rate: 1 } }, {}, { ...ANN, hiredOn: null }).waiting).toEqual([
      { for: "hire_date" },
    ]);
  });
});

describe("bonuses paid by the event", () => {
  const ask = (event: BonusRules["event"], more: Partial<Parameters<typeof eventsOf>[0]> = {}) =>
    eventsOf({
      versions: [{ effectiveFrom: "2026-01-01", rules: rules({ event }) }],
      runs: { from: "2026-01-01", to: null },
      span: { from: "2026-01-01", to: "2026-12-31" },
      driver: ANN,
      safety: [],
      referred: [],
      ...more,
    }).map((e) => [e.key, e.day, e.result.amount]);

  it("pays a clean inspection by its level, once it is known to be clean", () => {
    const inspection = (s: Partial<SafetyFact>) => kept({ kind: "roadside_inspection", ...s });
    const safety = [
      inspection({ id: "a", finding: "clean", level: 1 }),
      inspection({ id: "b", finding: "clean", level: 3 }),
      inspection({ id: "c", finding: "violations", level: 1 }),
      inspection({ id: "d" }),
    ];
    expect(
      ask({ on: "clean_inspection", amount: 50, levels: [{ level: 1, amount: 100 }] }, { safety }),
    ).toEqual([
      ["inspection:a", "2026-11-12", 100],
      ["inspection:b", "2026-11-12", 50],
      ["inspection:d", "2026-11-12", null],
    ]);
  });

  it("pays an anniversary by the years worked", () => {
    expect(ask({ on: "anniversary", amount: 100, perYear: true })).toEqual([["years:2", "2026-03-01", 200]]);
    expect(
      ask(
        { on: "anniversary", amount: 100, perYear: true },
        { driver: { ...ANN, terminatedOn: "2026-02-01" } },
      ),
    ).toEqual([]);
  });

  it("pays installments as promised on the day of hire, while they stay", () => {
    const hired = {
      on: "hired",
      installments: [
        { days: 30, amount: 500 },
        { days: 90, amount: 1000 },
      ],
    } as const;
    const bob = { ...ANN, id: "bob", name: "Bob", hiredOn: "2026-06-01" };
    const versions = [
      {
        effectiveFrom: "2026-01-01",
        rules: rules({ event: { on: "hired", installments: [...hired.installments] } }),
      },
      {
        effectiveFrom: "2026-07-01",
        rules: rules({ event: { on: "hired", installments: [{ days: 30, amount: 1 }] } }),
      },
    ];
    // Also after the program's last day.
    const runs = { from: "2026-01-01", to: "2026-06-30" };
    expect(ask(null, { versions, runs, driver: bob })).toEqual([
      ["hired:30", "2026-07-01", 500],
      ["hired:90", "2026-08-30", 1000],
    ]);
    expect(ask(null, { versions, runs, driver: { ...bob, terminatedOn: "2026-08-01" } })).toHaveLength(1);
    // Hired before the program began.
    expect(ask(null, { versions, runs, driver: { ...bob, hiredOn: "2025-12-31" } })).toEqual([]);
  });

  it("pays a referral to who made it, while both are here", () => {
    const event = { on: "referral" as const, installments: [{ days: 60, amount: 750 }] };
    const bob = { ...ANN, id: "bob", name: "Bob", hiredOn: "2026-06-01" };
    expect(ask(event, { referred: [bob] })).toEqual([["referral:bob:60", "2026-07-31", 750]]);
    expect(ask(event, { referred: [{ ...bob, terminatedOn: "2026-07-01" }] })).toEqual([]);
    expect(ask(event, { referred: [bob], driver: { ...ANN, terminatedOn: "2026-07-01" } })).toEqual([]);
  });
});

describe("a must that looks back", () => {
  const WEEK = { from: "2026-12-20", to: "2026-12-26" };
  const base = { basis: "per_mile", rate: 0.05 } as const;
  const musts = [{ measure: "preventable_accidents" as const, goal: 0, days: 90 }];
  const week = (day: string, r: Given = {}, finding: SafetyFact["finding"] = "preventable") =>
    run(
      { base, musts, ...r },
      { trips: [trip({ day: "2026-12-22" })], safety: [kept({ day, finding })] },
      ANN,
      WEEK,
    );
  it("counts so many days up to the period's last, and says when it is clear", () => {
    // 90 days up to 26 December begin on 28 September.
    expect(week("2026-09-28")).toMatchObject({
      amount: 0,
      musts: [{ met: false, days: 90, clearOn: "2026-12-27" }],
      measured: [{ days: 90, value: 1, against: [{ day: "2026-09-28" }] }],
    });
    expect(week("2026-09-27")).toMatchObject({ amount: 50, musts: [{ met: true, clearOn: null }] });
    // Not what happened after the period.
    expect(week("2026-12-27").amount).toBe(50);
  });
  it("counts the period alone without days, and never less than it", () => {
    const one = { measure: "preventable_accidents" as const, goal: 0 };
    expect(week("2026-12-19", { musts: [one] }).amount).toBe(50);
    expect(week("2026-12-20", { musts: [one] })).toMatchObject({ amount: 0, musts: [{ clearOn: null }] });
    expect(week("2026-12-20", { musts: [{ ...one, days: 2 }] })).toMatchObject({
      amount: 0,
      musts: [{ clearOn: "2026-12-27" }],
    });
  });
  it("waits for a record nobody decided", () => {
    expect(week("2026-10-10", {}, null)).toMatchObject({ amount: null, waiting: [{ for: "finding" }] });
  });
  it("is clear once enough of the records are old", () => {
    const safety = ["2026-10-01", "2026-12-01", "2026-11-01"].map((day) =>
      kept({ day, kind: "violation", finding: "upheld" }),
    );
    const r = { base, musts: [{ measure: "violations" as const, goal: 1, days: 90 }] };
    expect(run(r, { trips: [trip({ day: "2026-12-22" })], safety }, ANN, WEEK).musts).toMatchObject([
      { met: false, clearOn: "2027-01-30" },
    ]);
  });
});

describe("periods and versions", () => {
  it("are whole calendar months, quarters and years", () => {
    expect(periodAt("month", "2028-02-10")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(periodAt("quarter", "2026-12-31")).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(periodsIn("month", "2026-11-15", "2027-01-01").map((p) => p.from)).toEqual([
      "2026-11-01",
      "2026-12-01",
      "2027-01-01",
    ]);
    expect(periodName("quarter", { from: "2026-10-01", to: "2026-12-31" })).toBe("Q4 2026");
    expect(periodName("month", NOV)).toBe("November 2026");
    expect(periodName("event", { from: "2026-12-03", to: "2026-12-03" })).toBe("Dec 3, 2026");
    expect(yearsLater("2024-02-29", 4)).toBe("2028-02-29");
    expect(reviewFrom("month", "2026-02-10")).toBe("2025-11-01");
    expect(reviewFrom("quarter", "2026-02-10")).toBe("2025-07-01");
  });
  it("follow a driver's pay schedule, and are named by their days", () => {
    const weekly = { frequency: "weekly", anchor: "2026-12-06", payDayOffsetDays: 5 } as const;
    const runs = { from: "2026-12-09", to: null };
    const cut = null;
    const on = (day: string) => ({ from: day, to: day });
    // Without a schedule: weeks from Sunday. The first is cut to the program's days.
    for (const s of [weekly, null])
      expect(payPeriodsIn(s, { from: "2026-12-01", to: "2026-12-20" }, runs, [])).toEqual([
        { from: "2026-12-09", to: "2026-12-12", cut: { days: 4, of: 7 } },
        { from: "2026-12-13", to: "2026-12-19", cut },
        { from: "2026-12-20", to: "2026-12-26", cut },
      ]);
    expect(payPeriodsIn(weekly, on("2026-12-30"), { ...runs, to: "2026-12-29" }, [])).toEqual([]);
    expect(periodName("pay_period", { from: "2026-12-20", to: "2026-12-26" })).toBe("Dec 20 to 26, 2026");
    expect(periodName("pay_period", { from: "2026-12-27", to: "2027-01-02" })).toBe("Dec 27 to Jan 2, 2027");
    expect(periodName("pay_period", on("2026-12-20"))).toBe("Dec 20, 2026");
  });
  it("never cover a decided day again when the schedule changes", () => {
    const decided = [
      { from: "2026-12-13", to: "2026-12-19" },
      { from: "2026-12-06", to: "2026-12-12" },
    ];
    const runs = { from: "2026-01-01", to: null };
    const asked = { from: "2026-12-01", to: "2026-12-31" };
    const cut = null;
    const now = (s: Parameters<typeof payPeriodsIn>[0]) => payPeriodsIn(s, asked, runs, decided);
    expect(now({ frequency: "weekly", anchor: "2026-12-07", payDayOffsetDays: 0 })).toEqual([
      { from: "2026-11-30", to: "2026-12-05", cut: { days: 6, of: 7 } },
      { from: "2026-12-20", to: "2026-12-20", cut: { days: 1, of: 7 } },
      { from: "2026-12-21", to: "2026-12-27", cut },
      { from: "2026-12-28", to: "2027-01-03", cut },
    ]);
    expect(now({ frequency: "monthly", payDayOffsetDays: 0 })).toEqual([
      { from: "2026-12-01", to: "2026-12-05", cut: { days: 5, of: 31 } },
      { from: "2026-12-20", to: "2026-12-31", cut: { days: 12, of: 31 } },
    ]);
  });
  it("pay a set amount and the most for the part of a period that is left", () => {
    const part = (r: Given) => score(given(r), facts(), ANN, NOV, { days: 3, of: 7 });
    const base = { basis: "amount", rate: 70 } as const;
    expect(part({ base })).toMatchObject({ amount: 30, base: { quantity: 0.4286 }, cut: { days: 3, of: 7 } });
    expect(part({ base: { basis: "per_mile", rate: 0.05 } }).amount).toBe(50);
    expect(part({ base: { basis: "per_mile", rate: 0.05 }, maxAmount: 35 })).toMatchObject({
      amount: 15,
      capped: true,
    });
  });
  it("take the latest rules begun by the period's first day", () => {
    const v = [
      { effectiveFrom: "2026-11-01" },
      { effectiveFrom: "2026-12-01" },
      { effectiveFrom: "2026-01-01" },
    ];
    expect(rulesOn(v, "2026-11-01")).toBe(v[0]);
    expect(rulesOn(v, "2025-12-31")).toBeUndefined();
  });
});

describe("rules that make no sense", () => {
  const paths = (period: "pay_period" | "month" | "event", r: Given) =>
    faultsOf(period, given(r)).map((f) => f.path);
  it("are refused", () => {
    expect(paths("month", {})).toEqual(["rules.base"]);
    expect(paths("event", {})).toEqual(["rules.event"]);
    expect(paths("month", { base: { basis: "percent", rate: 101 } })).toEqual(["rules.base.rate"]);
    expect(
      paths("month", {
        extras: [
          {
            measure: "idle_percent",
            basis: "amount",
            steps: [
              { goal: 10, rate: 5 },
              { goal: 20, rate: 50 },
            ],
          },
        ],
      }),
    ).toEqual(["rules.extras.0.steps"]);
    expect(
      paths("month", {
        base: { basis: "amount", rate: 5 },
        musts: [{ measure: "on_time_percent", goal: 101 }],
      }),
    ).toEqual(["rules.musts.0.goal"]);
  });
});
