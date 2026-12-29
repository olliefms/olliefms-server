import type {
  BonusPeriod,
  DriverClassification,
  DriverMeasure,
  SafetyFinding,
  SafetyKind,
} from "../db/schema/index.js";
import { type PaySchedule, periodOf } from "../settlements/schedule.js";

// Driver bonuses (docs/design/bonuses.md): what a program's rules are, the
// periods they run by, and what a driver's record comes to under them. Pure:
// src/bonuses/facts.ts reads the records.

// ---- what can be measured ----

// better: whether a higher or a lower number is the better one.
export const MEASURES = {
  miles: { better: "higher", label: "Miles" },
  trips: { better: "higher", label: "Trips" },
  loads: { better: "higher", label: "Loads delivered" },
  on_time_percent: { better: "higher", label: "On-time stops" },
  paperwork_percent: { better: "higher", label: "Delivery paperwork in on time" },
  inspections_percent: { better: "higher", label: "Trips with an inspection report" },
  clean_inspections: { better: "higher", label: "Clean roadside inspections" },
  preventable_accidents: { better: "lower", label: "Preventable accidents" },
  violations: { better: "lower", label: "Violations" },
  failed_inspections: { better: "lower", label: "Roadside inspections with violations" },
  complaints: { better: "lower", label: "Complaints" },
  fuel_mpg: { better: "higher", label: "Fuel economy" },
  idle_percent: { better: "lower", label: "Idling" },
  speeding_events: { better: "lower", label: "Speeding events" },
  hard_braking_events: { better: "lower", label: "Hard braking events" },
  safety_score: { better: "higher", label: "Safety score" },
} as const satisfies Record<string, { better: "higher" | "lower"; label: string }>;
export type Measure = keyof typeof MEASURES;
export const MEASURE_NAMES = Object.keys(MEASURES) as [Measure, ...Measure[]];
export const isPercent = (m: Measure) => m.endsWith("_percent") || m === "safety_score";

// ---- rules ----

// per_mile: dollars for each mile driven. amount: dollars. percent: of what
// the driver's trips in the period paid.
export const BONUS_BASES = ["per_mile", "amount", "percent"] as const;
export type BonusBasis = (typeof BONUS_BASES)[number];

export type Installment = { days: number; amount: number };
export type EventRule =
  // levels: another amount for an inspection of that level.
  | { on: "clean_inspection"; amount: number; levels: Array<{ level: number; amount: number }> }
  | { on: "anniversary"; amount: number; perYear: boolean }
  // So many days after the driver was hired.
  | { on: "hired"; installments: Installment[] }
  // So many days after a driver they referred was hired.
  | { on: "referral"; installments: Installment[] };

export type BonusRules = {
  // Null: whoever it is.
  who: {
    classifications: DriverClassification[] | null;
    driverIds: string[] | null;
    fleetIds: string[] | null;
    payPlanIds: string[] | null;
    minDaysEmployed: number | null;
  };
  // Every one has to be met for anything to be paid.
  // days: counted over so many days up to the period's last, however short the
  // period; null: over the period.
  musts: Array<{ measure: Measure; goal: number; days: number | null }>;
  // Paid when the musts are met.
  base: { basis: BonusBasis; rate: number } | null;
  // Each pays by itself, at the best step reached.
  extras: Array<{ measure: Measure; basis: BonusBasis; steps: Array<{ goal: number; rate: number }> }>;
  maxAmount: number | null;
  // How late still counts as on time.
  graceMinutes: number;
  // How long after leaving a delivery its paperwork is in on time.
  paperworkHours: number;
  // For a program that pays by the event, instead of the musts, base and extras.
  event: EventRule | null;
};

export const measuresOf = (r: BonusRules): Set<Measure> =>
  new Set([...r.musts.map((m) => m.measure), ...r.extras.map((e) => e.measure)]);
export const basesOf = (r: BonusRules): Set<BonusBasis> =>
  new Set([...(r.base ? [r.base.basis] : []), ...r.extras.map((e) => e.basis)]);

// ---- periods ----

export type Span = { from: string; to: string };
const DAY_MS = 86_400_000;
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const plusDays = (day: string, n: number) => dayOf(Date.parse(day) + n * DAY_MS);
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

const MONTHS = { month: 1, quarter: 3, year: 12 } as const;
export type CalendarPeriod = keyof typeof MONTHS;

// The calendar month, quarter or year that holds a day.
export function periodAt(period: CalendarPeriod, day: string): Span {
  const size = MONTHS[period];
  const y = Number(day.slice(0, 4));
  const m = Math.floor((Number(day.slice(5, 7)) - 1) / size) * size;
  return { from: dayOf(Date.UTC(y, m, 1)), to: dayOf(Date.UTC(y, m + size, 0)) };
}
// The periods from one day to another, oldest first, each whole.
export function periodsIn(period: CalendarPeriod, from: string, to: string): Span[] {
  const out: Span[] = [];
  for (let p = periodAt(period, from); p.from <= to; p = periodAt(period, plusDays(p.to, 1))) out.push(p);
  return out;
}

// For a driver with no pay schedule of their own or the company's: weeks from
// Sunday to Saturday.
const WEEKLY: PaySchedule = { frequency: "weekly", payDayOffsetDays: 0 };
export const payPeriodAt = (schedule: PaySchedule | null, day: string): Span => {
  const p = periodOf(schedule ?? WEEKLY, day);
  return { from: p.start, to: p.end };
};
// A pay period of which only some days count: so many of so many.
export type Cut = { days: number; of: number };
export const overlaps = (a: Span, b: Span) => a.from <= b.to && b.from <= a.to;
// A driver's pay periods that touch some days, cut to the days a program runs
// and by the periods decided already: after a change of schedule the new
// periods cross the old ones, and no day may be paid twice. A set amount is then
// paid for the days that are left.
export function payPeriodsIn(
  schedule: PaySchedule | null,
  asked: Span,
  runs: { from: string; to: string | null },
  decided: readonly Span[],
): Array<Span & { cut: Cut | null }> {
  const out: Array<Span & { cut: Cut | null }> = [];
  const done = [...decided].sort((a, b) => a.from.localeCompare(b.from));
  for (
    let p = payPeriodAt(schedule, asked.from);
    p.from <= asked.to;
    p = payPeriodAt(schedule, plusDays(p.to, 1))
  ) {
    const of = daysBetween(p.from, p.to) + 1;
    const add = (s: Span) => {
      const days = daysBetween(s.from, s.to) + 1;
      out.push({ ...s, cut: days < of ? { days, of } : null });
    };
    let from = p.from < runs.from ? runs.from : p.from;
    const to = runs.to !== null && runs.to < p.to ? runs.to : p.to;
    for (const d of done) {
      if (d.to < from || d.from > to) continue;
      if (d.from > from) add({ from, to: plusDays(d.from, -1) });
      from = plusDays(d.to, 1);
    }
    if (from <= to) add({ from, to });
  }
  return out.filter((s) => overlaps(s, asked));
}
// The first day of each month in a span.
export const monthsIn = (s: Span) => periodsIn("month", s.from, s.to).map((p) => p.from);

// The same day so many years later; 29 February becomes 1 March.
export function yearsLater(day: string, n: number): string {
  return dayOf(Date.UTC(Number(day.slice(0, 4)) + n, Number(day.slice(5, 7)) - 1, Number(day.slice(8))));
}

// A period in words, as the pay statement names it.
export function periodName(period: BonusPeriod, s: Span): string {
  const y = s.from.slice(0, 4);
  if (period === "year") return y;
  if (period === "quarter") return `Q${Math.ceil(Number(s.from.slice(5, 7)) / 3)} ${y}`;
  if (period === "pay_period" && s.from !== s.to) {
    // "Dec 20 to 26, 2026", "Dec 27 to Jan 2, 2027".
    const at = (day: string, o: Intl.DateTimeFormatOptions) =>
      new Intl.DateTimeFormat("en-US", { ...o, timeZone: "UTC" }).format(Date.parse(day));
    const end = s.from.slice(0, 7) === s.to.slice(0, 7) ? at(s.to, { day: "numeric" }) : undefined;
    const short = { month: "short", day: "numeric" } as const;
    return `${at(s.from, short)} to ${end ?? at(s.to, short)}, ${s.to.slice(0, 4)}`;
  }
  // "March 2027", or for an event its day, "Mar 5, 2027".
  const parts: Intl.DateTimeFormatOptions =
    period === "month"
      ? { month: "long", year: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" };
  return new Intl.DateTimeFormat("en-US", { ...parts, timeZone: "UTC" }).format(Date.parse(s.from));
}

// The rules that count from a day: the latest version begun by then.
export function rulesOn<V extends { effectiveFrom: string }>(versions: readonly V[], day: string) {
  let found: V | undefined;
  for (const v of versions)
    if (v.effectiveFrom <= day && (!found || v.effectiveFrom > found.effectiveFrom)) found = v;
  return found;
}

// ---- who ----

export type Employee = {
  id: string;
  name: string;
  classification: string;
  fleetId: string | null;
  // The plan that pays them, whoever chose it. Null: none, before pay plans.
  payPlanId: string | null;
  hiredOn: string | null;
  terminatedOn: string | null;
  // The day the driver was archived.
  archivedOn: string | null;
};

// Whether a driver worked at the company on a day, as far as it is known.
export const employedOn = (d: Employee, day: string) =>
  (d.hiredOn === null || d.hiredOn <= day) &&
  (d.terminatedOn === null || d.terminatedOn >= day) &&
  (d.archivedOn === null || d.archivedOn > day);

// The one place that says whom a program is for: a driver fits every list it has.
export function meant(who: BonusRules["who"], d: Employee): boolean {
  const among = (list: string[] | null, v: string | null) => !list || (v !== null && list.includes(v));
  return (
    among(who.classifications, d.classification) &&
    among(who.driverIds, d.id) &&
    among(who.fleetIds, d.fleetId) &&
    among(who.payPlanIds, d.payPlanId)
  );
}

// ---- a driver's record ----

export type TripFact = {
  id: string;
  number: string;
  // The day it ended, in the driver's pay time zone.
  day: string;
  // Delivered, and not closed by the office yet: its miles and pay may change.
  open: boolean;
  // Loaded and deadhead; null while either is missing.
  miles: number | null;
  loads: number;
  // Worked out only when a rule pays by it; null when it can't be.
  pay: number | null;
  inspected: boolean;
  stops: Array<{ id: string; name: string; lateMinutes: number; excused: string | null }>;
  // A delivery's paperwork: how many hours after leaving it came in; null: it
  // has not. due: hours gone by since.
  papers: Array<{
    stopId: string;
    name: string;
    hours: number | null;
    since: number;
    excused: string | null;
  }>;
};
export type SafetyFact = {
  id: string;
  kind: SafetyKind;
  day: string;
  finding: SafetyFinding | null;
  level: number | null;
};
export type MeasureFact = { month: string; measure: DriverMeasure; value: number };
export type DriverFacts = { trips: TripFact[]; safety: SafetyFact[]; measures: MeasureFact[] };
export const NO_FACTS: DriverFacts = { trips: [], safety: [], measures: [] };

// ---- results ----

export type Waiting =
  | { for: "trip_open" | "trip_miles" | "trip_pay"; tripId: string; tripNumber: string }
  | { for: "paperwork"; tripId: string; tripNumber: string; stopId: string }
  | { for: "finding"; recordId: string; day: string }
  | { for: "measure"; measure: DriverMeasure; month: string }
  | { for: "hire_date" };

// Something that counted against a measure, or was left out as excused.
export type Item = {
  day: string;
  tripId: string | null;
  tripNumber: string | null;
  stopId: string | null;
  place: string | null;
  // Minutes late, or hours the paperwork took.
  late: number | null;
  recordId: string | null;
  excused: string | null;
};
export type Measured = {
  measure: Measure;
  // As the must has it: over how many days, instead of the period.
  days: number | null;
  // Null: nothing to measure.
  value: number | null;
  // For a percent worked out here: so many of so many.
  good: number | null;
  of: number | null;
  against: Item[];
  excused: Item[];
};
export type BonusPart = {
  basis: BonusBasis;
  rate: number;
  // Miles, or dollars of trip pay; for a set amount 1, or the part of the
  // period that counts.
  quantity: number;
  amount: number;
};
export type BonusResult = {
  // What it comes to; null while something it needs is missing.
  amount: number | null;
  // As things stand, leaving out what is missing.
  soFar: number;
  waiting: Waiting[];
  // clearOn: for a must missed over so many days, the first day it is met again
  // if nothing more happens. Null: met, or it counts the period alone.
  musts: Array<{
    measure: Measure;
    goal: number;
    days: number | null;
    met: boolean;
    clearOn: string | null;
  }>;
  base: BonusPart | null;
  extras: Array<{
    measure: Measure;
    // The step reached; null: none.
    goal: number | null;
    part: BonusPart | null;
    next: { goal: number; basis: BonusBasis; rate: number } | null;
  }>;
  measured: Measured[];
  // Part of a pay period: set amounts and the highest amount are for its share.
  cut: Cut | null;
  // The program's highest amount cut it.
  capped: boolean;
  // No trip in the period: nothing is paid for it.
  noTrips: boolean;
  // Decided already, and the driver turns out not to have worked here on the
  // period's last day, or not for long enough: nothing is due.
  notEmployed: boolean;
  event: { on: EventRule["on"]; day: string; about: string | null } | null;
};

// To the cent, half a cent up. Twelve digits first: 513 x 0.015 is 7.695, and
// a computer's 7.694999999999999.
const cents = (n: number) => Math.round(Number((n * 100).toPrecision(12))) / 100;
const MOST_ITEMS = 100;

type Found = Measured & {
  waiting: Waiting[];
  // The exact number, for the comparison; value is rounded for people.
  exact: number | null;
  // The days of a safety record that were counted, latest first.
  counted: string[];
};

// Rounded so that it never looks better than it is.
const shown = (m: Measure, v: number) =>
  MEASURES[m].better === "higher" ? Math.floor(v * 100 + 1e-6) / 100 : Math.ceil(v * 100 - 1e-6) / 100;

const tripItem = (t: TripFact): Item => ({
  day: t.day,
  tripId: t.id,
  tripNumber: t.number,
  stopId: null,
  place: null,
  late: null,
  recordId: null,
  excused: null,
});

const SAFETY_MEASURES: Partial<Record<Measure, { kind: SafetyKind; finding: SafetyFinding }>> = {
  preventable_accidents: { kind: "accident", finding: "preventable" },
  violations: { kind: "violation", finding: "upheld" },
  failed_inspections: { kind: "roadside_inspection", finding: "violations" },
  complaints: { kind: "complaint", finding: "upheld" },
  clean_inspections: { kind: "roadside_inspection", finding: "clean" },
};

// So many days up to the period's last, and never less than the period.
const reachOf = (span: Span, days: number | null) => Math.max(days ?? 0, daysBetween(span.from, span.to) + 1);

function measureOf(m: Measure, days: number | null, r: BonusRules, f: DriverFacts, span: Span): Found {
  const waiting: Waiting[] = [];
  const against: Item[] = [];
  const excused: Item[] = [];
  const counted: string[] = [];
  const closed = f.trips.filter((t) => !t.open);
  const tripsWait = () => {
    for (const t of f.trips)
      if (t.open) waiting.push({ for: "trip_open", tripId: t.id, tripNumber: t.number });
  };
  const done = (exact: number | null, good: number | null = null, of: number | null = null): Found => ({
    measure: m,
    days,
    exact,
    counted,
    value: exact === null ? null : shown(m, exact),
    good,
    of,
    against: against.slice(0, MOST_ITEMS),
    excused: excused.slice(0, MOST_ITEMS),
    waiting,
  });
  const percent = (good: number, of: number) => done(of === 0 ? null : (good * 100) / of, good, of);

  const kept = SAFETY_MEASURES[m];
  if (kept) {
    const since = plusDays(span.to, 1 - reachOf(span, days));
    for (const s of f.safety) {
      if (s.kind !== kept.kind || s.day < since || s.day > span.to) continue;
      if (s.finding === null) waiting.push({ for: "finding", recordId: s.id, day: s.day });
      if (s.finding !== kept.finding) continue;
      counted.push(s.day);
      if (MEASURES[m].better === "lower")
        against.push({
          day: s.day,
          tripId: null,
          tripNumber: null,
          stopId: null,
          place: null,
          late: null,
          recordId: s.id,
          excused: null,
        });
    }
    counted.sort((a, b) => b.localeCompare(a));
    return done(counted.length);
  }

  switch (m) {
    case "trips":
      tripsWait();
      return done(closed.length);
    case "loads":
      tripsWait();
      return done(closed.reduce((n, t) => n + t.loads, 0));
    case "miles": {
      tripsWait();
      for (const t of closed)
        if (t.miles === null) waiting.push({ for: "trip_miles", tripId: t.id, tripNumber: t.number });
      return done(closed.reduce((n, t) => n + (t.miles ?? 0), 0));
    }
    case "on_time_percent": {
      tripsWait();
      let of = 0;
      for (const t of closed)
        for (const s of t.stops) {
          const late = s.lateMinutes > r.graceMinutes;
          const item = {
            ...tripItem(t),
            stopId: s.id,
            place: s.name,
            late: s.lateMinutes,
            excused: s.excused,
          };
          if (late && s.excused !== null) {
            excused.push(item);
            continue;
          }
          of++;
          if (late) against.push(item);
        }
      return percent(of - against.length, of);
    }
    case "paperwork_percent": {
      tripsWait();
      let of = 0;
      for (const t of closed)
        for (const p of t.papers) {
          const inTime = p.hours !== null && p.hours <= r.paperworkHours;
          const item = {
            ...tripItem(t),
            stopId: p.stopId,
            place: p.name,
            late: p.hours === null ? null : Math.round(p.hours * 10) / 10,
            excused: p.excused,
          };
          if (!inTime && p.excused !== null) {
            excused.push(item);
            continue;
          }
          if (p.hours === null && p.since <= r.paperworkHours) {
            waiting.push({ for: "paperwork", tripId: t.id, tripNumber: t.number, stopId: p.stopId });
            continue;
          }
          of++;
          if (!inTime) against.push(item);
        }
      return percent(of - against.length, of);
    }
    case "inspections_percent":
      tripsWait();
      for (const t of closed) if (!t.inspected) against.push(tripItem(t));
      return percent(closed.length - against.length, closed.length);
    default:
      break;
  }

  // What other systems keep by the month: counts are added up, the rest is an
  // average by the miles of each month.
  const kind = m as DriverMeasure;
  const values = f.measures.filter((v) => v.measure === kind);
  let sum = 0;
  let weight = 0;
  let any = false;
  const isCount = kind === "speeding_events" || kind === "hard_braking_events";
  for (const month of monthsIn(span)) {
    const trips = f.trips.filter((t) => t.day.slice(0, 7) === month.slice(0, 7));
    const value = values.find((v) => v.month === month)?.value;
    if (value === undefined) {
      if (trips.length) waiting.push({ for: "measure", measure: kind, month });
      continue;
    }
    if (isCount) {
      sum += value;
      any = true;
      continue;
    }
    let miles = 0;
    for (const t of trips) {
      if (t.open) waiting.push({ for: "trip_open", tripId: t.id, tripNumber: t.number });
      else if (t.miles === null) waiting.push({ for: "trip_miles", tripId: t.id, tripNumber: t.number });
      else miles += t.miles;
    }
    if (miles <= 0) continue;
    any = true;
    weight += miles;
    sum += kind === "fuel_mpg" ? miles / value : miles * value;
  }
  if (!any) return done(null);
  if (isCount) return done(sum);
  return done(kind === "fuel_mpg" ? weight / sum : sum / weight);
}

const reaches = (m: Measure, value: number, goal: number) =>
  MEASURES[m].better === "higher" ? value >= goal - 1e-9 : value <= goal + 1e-9;
// A count that only grows: what is missing can't undo a goal already reached,
// or a limit already passed.
const ONLY_GROWS: ReadonlySet<Measure> = new Set<Measure>([
  "miles",
  "trips",
  "loads",
  "clean_inspections",
  "preventable_accidents",
  "violations",
  "failed_inspections",
  "complaints",
  "speeding_events",
  "hard_braking_events",
]);

// The better of two goals of one measure.
const harder = (m: Measure, a: number, b: number) => (MEASURES[m].better === "higher" ? b - a : a - b);

const once = (list: Waiting[]) => {
  const seen = new Set<string>();
  return list.filter((w) => {
    const k = JSON.stringify(w);
    return seen.has(k) ? false : seen.add(k);
  });
};

// What a driver's period comes to. The facts are the period's own.
export function score(
  r: BonusRules,
  f: DriverFacts,
  d: Employee,
  span: Span,
  cut: Cut | null = null,
): BonusResult {
  const share = (n: number) => (cut ? cents((n * cut.days) / cut.of) : n);
  const waiting: Waiting[] = [];
  const found = new Map<string, Found>();
  const get = (m: Measure, days: number | null = null) => {
    const key = `${m}:${days}`;
    const v = found.get(key) ?? measureOf(m, days, r, f, span);
    found.set(key, v);
    return v;
  };
  const noTrips = f.trips.length === 0;

  if (r.who.minDaysEmployed !== null && d.hiredOn === null) waiting.push({ for: "hire_date" });
  // A trip counts once it is closed: with none closed yet, nothing is certain.
  if (f.trips.every((t) => t.open))
    for (const t of f.trips) waiting.push({ for: "trip_open", tripId: t.id, tripNumber: t.number });

  let failed = noTrips;
  const musts = r.musts.map(({ measure, goal, days }) => {
    const v = get(measure, days);
    const met = v.exact === null || reaches(measure, v.exact, goal);
    const settled =
      v.waiting.length === 0 ||
      (ONLY_GROWS.has(measure) && v.exact !== null && met === (MEASURES[measure].better === "higher"));
    if (!settled) waiting.push(...v.waiting);
    else if (!met) failed = true;
    // Clear once the record that is one too many is out of the days counted.
    const last = days !== null && !met && MEASURES[measure].better === "lower" && v.counted[Math.floor(goal)];
    return { measure, goal, days, met, clearOn: last ? plusDays(last, reachOf(span, days)) : null };
  });
  const met = !noTrips && musts.every((m) => m.met);

  // What a part of the bonus is counted by.
  const closed = f.trips.filter((t) => !t.open);
  const quantityOf = (basis: BonusBasis): number => {
    if (basis === "amount") return cut ? Math.round((cut.days / cut.of) * 1e4) / 1e4 : 1;
    for (const t of f.trips)
      if (t.open) waiting.push({ for: "trip_open", tripId: t.id, tripNumber: t.number });
    let n = 0;
    for (const t of closed) {
      const v = basis === "per_mile" ? t.miles : t.pay;
      if (v === null)
        waiting.push({
          for: basis === "per_mile" ? "trip_miles" : "trip_pay",
          tripId: t.id,
          tripNumber: t.number,
        });
      else n += v;
    }
    return basis === "per_mile" ? Math.round(n * 10) / 10 : cents(n);
  };
  const part = (basis: BonusBasis, rate: number): BonusPart => {
    const quantity = quantityOf(basis);
    return {
      basis,
      rate,
      quantity,
      amount:
        basis === "amount"
          ? share(rate)
          : cents(basis === "percent" ? (quantity * rate) / 100 : quantity * rate),
    };
  };

  const base = r.base && met ? part(r.base.basis, r.base.rate) : null;
  const extras = r.extras.map((e) => {
    const v = get(e.measure);
    // Nothing to measure earns nothing extra.
    const steps = [...e.steps].sort((a, b) => harder(e.measure, b.goal, a.goal));
    const reached = steps.filter((s) => v.exact !== null && reaches(e.measure, v.exact, s.goal)).at(-1);
    const next = steps.find((s) => v.exact === null || !reaches(e.measure, v.exact, s.goal));
    const top = steps.at(-1);
    // More of it can only leave the best step reached as it is.
    const settled =
      v.waiting.length === 0 ||
      (ONLY_GROWS.has(e.measure) &&
        (MEASURES[e.measure].better === "higher" ? reached !== undefined && reached === top : !reached));
    if (!settled) waiting.push(...v.waiting);
    return {
      measure: e.measure,
      goal: reached?.goal ?? null,
      part: reached && met ? part(e.basis, reached.rate) : null,
      next: next ? { goal: next.goal, basis: e.basis, rate: next.rate } : null,
    };
  });

  const sum = cents((base?.amount ?? 0) + extras.reduce((n, e) => n + (e.part?.amount ?? 0), 0));
  const most = r.maxAmount === null ? null : share(r.maxAmount);
  const capped = most !== null && sum > most;
  const soFar = capped ? most : sum;
  // A must that is missed for good ends it: nothing is left to wait for.
  const wait = failed ? [] : once(waiting);
  return {
    amount: wait.length ? null : failed ? 0 : soFar,
    soFar: failed ? 0 : soFar,
    waiting: wait,
    musts,
    base,
    extras,
    measured: [...found.values()].map(({ waiting: _, exact: __, counted: ___, ...m }) => m),
    cut,
    capped,
    noTrips,
    notEmployed: false,
    event: null,
  };
}

// What a decided bonus comes to once its driver no longer had the time in.
export const withoutPay = (r: BonusResult): BonusResult => ({
  ...r,
  amount: 0,
  soFar: 0,
  waiting: [],
  notEmployed: true,
});

// The part of a driver's facts that belongs to a span. The safety record stays
// whole, for the musts that look back further.
export const factsIn = (f: DriverFacts, s: Span): DriverFacts => {
  const within = (day: string) => day >= s.from && day <= s.to;
  return {
    trips: f.trips.filter((t) => within(t.day)),
    safety: f.safety,
    measures: f.measures.filter((m) => within(m.month)),
  };
};

// ---- events ----

// rules: those it is paid by.
export type BonusEvent = { key: string; day: string; rules: BonusRules; result: BonusResult };
export const eventResult = (
  amount: number | null,
  event: NonNullable<BonusResult["event"]>,
  waiting: Waiting[] = [],
): BonusResult => ({
  amount,
  soFar: amount ?? 0,
  waiting,
  musts: [],
  base: null,
  extras: [],
  measured: [],
  cut: null,
  capped: false,
  noTrips: false,
  notEmployed: false,
  event,
});

type Version = { effectiveFrom: string; rules: BonusRules };
export type EventsAsked = {
  versions: readonly Version[];
  // The days the program runs; to: null while it goes on.
  runs: { from: string; to: string | null };
  // The events of which days.
  span: Span;
  driver: Employee;
  safety: readonly SafetyFact[];
  // Those this driver referred.
  referred: readonly Employee[];
  // Decided already: whom the program is for is not asked again.
  anyone?: boolean;
};

// What happened in a span that a program pays a driver for.
export function eventsOf(a: EventsAsked): BonusEvent[] {
  const { driver: d, span } = a;
  const out: BonusEvent[] = [];
  const runsOn = (day: string) => day >= a.runs.from && (a.runs.to === null || day <= a.runs.to);
  const within = (day: string) => day >= span.from && day <= span.to;
  const ruleOn = (day: string) => {
    const rules = rulesOn(a.versions, day)?.rules;
    return rules?.event ? { who: rules.who, event: rules.event, rules } : undefined;
  };
  const may = (who: BonusRules["who"], day: string) =>
    employedOn(d, day) &&
    (a.anyone || meant(who, d)) &&
    (who.minDaysEmployed === null ||
      (d.hiredOn !== null && daysBetween(d.hiredOn, day) >= who.minDaysEmployed));

  for (const s of a.safety) {
    if (s.kind !== "roadside_inspection" || !within(s.day) || !runsOn(s.day)) continue;
    const rule = ruleOn(s.day);
    if (rule?.event.on !== "clean_inspection" || s.finding === "violations") continue;
    const e = rule.event;
    const about = { on: e.on, day: s.day, about: s.id };
    const undated = rule.who.minDaysEmployed !== null && d.hiredOn === null;
    if (!may(undated ? { ...rule.who, minDaysEmployed: null } : rule.who, s.day)) continue;
    const waiting: Waiting[] = [
      ...(s.finding === null ? [{ for: "finding" as const, recordId: s.id, day: s.day }] : []),
      ...(undated ? [{ for: "hire_date" as const }] : []),
    ];
    out.push({
      key: `inspection:${s.id}`,
      day: s.day,
      rules: rule.rules,
      result: waiting.length
        ? eventResult(null, about, waiting)
        : eventResult(e.levels.find((l) => l.level === s.level)?.amount ?? e.amount, about),
    });
  }

  if (d.hiredOn !== null) {
    for (let n = 1; n <= 80; n++) {
      const day = yearsLater(d.hiredOn, n);
      if (day > span.to) break;
      if (!within(day) || !runsOn(day)) continue;
      const rule = ruleOn(day);
      if (rule?.event.on !== "anniversary" || !may(rule.who, day)) continue;
      const amount = rule.event.perYear ? cents(rule.event.amount * n) : rule.event.amount;
      out.push({
        key: `years:${n}`,
        day,
        rules: rule.rules,
        result: eventResult(amount, { on: "anniversary", day, about: String(n) }),
      });
    }
  }

  // An installment is what was promised when the driver was hired: the rules of
  // that day, whatever they are now, and also once the program takes no more.
  const installments = (hire: Employee, on: "hired" | "referral") => {
    if (hire.hiredOn === null || !runsOn(hire.hiredOn)) return;
    const rule = ruleOn(hire.hiredOn);
    if (rule?.event.on !== on) return;
    for (const i of rule.event.installments) {
      const day = plusDays(hire.hiredOn, i.days);
      if (!within(day) || !employedOn(hire, day) || !may(rule.who, day)) continue;
      out.push({
        key: on === "hired" ? `hired:${i.days}` : `referral:${hire.id}:${i.days}`,
        day,
        rules: rule.rules,
        result: eventResult(i.amount, { on, day, about: on === "hired" ? String(i.days) : hire.name }),
      });
    }
  };
  installments(d, "hired");
  for (const other of a.referred) installments(other, "referral");
  return out.sort((x, y) => x.day.localeCompare(y.day) || x.key.localeCompare(y.key));
}

// ---- rules that make sense ----

// Far above any bonus: 2 meant as cents is caught.
const MOST_PER_MILE = 1;

// Measures of other systems, one value for a month (driver_measure).
const MONTHLY: ReadonlySet<Measure> = new Set<Measure>([
  "fuel_mpg",
  "idle_percent",
  "speeding_events",
  "hard_braking_events",
  "safety_score",
]);

export type Fault = { path: string; message: string };
// What is wrong with a program's rules beyond the shape of each field.
export function faultsOf(period: BonusPeriod, r: BonusRules): Fault[] {
  const out: Fault[] = [];
  const say = (path: string, message: string) => out.push({ path: `rules.${path}`, message });
  const goalFits = (path: string, m: Measure, goal: number) => {
    if (isPercent(m) && goal > 100) say(path, "a percent is at most 100");
  };
  if (period === "event") {
    if (!r.event) say("event", "a program paid by the event says which");
    if (r.musts.length || r.base || r.extras.length || r.maxAmount !== null)
      say("event", "a program paid by the event has no musts, base, extras or maxAmount");
  } else {
    if (r.event) say("event", "only a program whose period is event has one");
    if (period === "pay_period")
      for (const [list, items] of [
        ["musts", r.musts],
        ["extras", r.extras],
      ] as const)
        items.forEach((x, i) => {
          if (MONTHLY.has(x.measure))
            say(`${list}.${i}.measure`, "is kept by the month: use a month, a quarter or a year");
        });
    if (!r.base && !r.extras.length) say("base", "say what it pays: a base, extras or both");
  }
  const rateFits = (path: string, basis: BonusBasis, rate: number) => {
    if (basis === "percent" && rate > 100) say(path, "a percent is at most 100");
    if (basis === "per_mile" && rate > MOST_PER_MILE) say(path, `at most ${MOST_PER_MILE} dollars a mile`);
  };
  if (r.base) rateFits("base.rate", r.base.basis, r.base.rate);
  r.musts.forEach((m, i) => {
    goalFits(`musts.${i}.goal`, m.measure, m.goal);
    if (r.musts.findIndex((o) => o.measure === m.measure && o.days === m.days) !== i)
      say(`musts.${i}.measure`, "each measure once, or once for each number of days");
    if (m.days !== null && !SAFETY_MEASURES[m.measure])
      say(`musts.${i}.days`, "only what is counted from the safety record looks back");
  });
  r.extras.forEach((e, i) => {
    if (r.extras.findIndex((o) => o.measure === e.measure) !== i)
      say(`extras.${i}.measure`, "each measure once; give it more steps");
    const steps = [...e.steps].sort((a, b) => harder(e.measure, b.goal, a.goal));
    e.steps.forEach((s, k) => {
      goalFits(`extras.${i}.steps.${k}.goal`, e.measure, s.goal);
      rateFits(`extras.${i}.steps.${k}.rate`, e.basis, s.rate);
    });
    if (steps.some((s, k) => k > 0 && s.rate <= (steps[k - 1] as { rate: number }).rate))
      say(`extras.${i}.steps`, "a harder goal pays more than an easier one");
  });
  const e = r.event;
  if (e && "installments" in e && new Set(e.installments.map((x) => x.days)).size !== e.installments.length)
    say("event.installments", "one installment for each number of days");
  if (e?.on === "clean_inspection" && new Set(e.levels.map((x) => x.level)).size !== e.levels.length)
    say("event.levels", "each level once");
  return out;
}
