import { and, eq, gte, inArray, isNull, lte, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { bonusAward } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { type CrewMember, crewOf, factsOf, needsOfRules, referredBy, today } from "./facts.js";
import { listPrograms, type Program } from "./programs.js";
import {
  type BonusResult,
  type BonusRules,
  type Cut,
  daysBetween,
  employedOn,
  eventsOf,
  factsIn,
  meant,
  NO_FACTS,
  overlaps,
  payPeriodsIn,
  periodAt,
  periodsIn,
  plusDays,
  rulesOn,
  type Span,
  score,
  withoutPay,
} from "./rules.js";

// What programs come to for drivers, worked out from the records each time it
// is asked for, and the list of what waits for the office.

type Db = Pick<Tx, "select">;
export type AwardRow = typeof bonusAward.$inferSelect;
export type Runs = Pick<Program, "id" | "period" | "startsOn" | "endsOn" | "versions">;
export type Due<P extends Runs = Program> = Span & {
  program: P;
  driver: CrewMember;
  key: string;
  // Those it was worked out by.
  rules: BonusRules;
  result: BonusResult;
};
type Asked<P extends Runs> = { program: P; span: Span };

const later = (a: string, b: string) => (a > b ? a : b);
const first = (days: string[]) => days.reduce((a, b) => (a < b ? a : b));
const last = (days: string[]) => days.reduce((a, b) => (a > b ? a : b));
const around = (spans: Span[]): Span => ({
  from: first(spans.map((s) => s.from)),
  to: last(spans.map((s) => s.to)),
});
// Days in the longest pay period.
const LONGEST = 31;
const earlier = (a: string, b: string | null) => (b === null || a < b ? a : b);
const idOf = (programId: string, driverId: string, key: string) => `${programId}:${driverId}:${key}`;
export const periodKey = (from: string) => `period:${from}`;

// The decisions that stand on pay-period bonuses around some days, by program
// and driver.
async function decidedPeriods(
  db: Db,
  asked: Asked<Runs>[],
  crew: CrewMember[],
): Promise<Map<string, AwardRow[]>> {
  // One that is only tried has no id, and nothing decided.
  const those = asked.filter((a) => a.program.period === "pay_period" && a.program.id);
  const out = new Map<string, AwardRow[]>();
  if (!those.length) return out;
  const some = crew.length === 1 ? crew[0] : undefined;
  const rows = await db
    .select()
    .from(bonusAward)
    .where(
      and(
        isNull(bonusAward.undoneAt),
        inArray(
          bonusAward.programId,
          those.map((a) => a.program.id),
        ),
        some ? eq(bonusAward.driverId, some.id) : undefined,
        // The periods that touch these days begin and end a month off at most.
        gte(bonusAward.toDay, plusDays(first(those.map((a) => a.span.from)), -LONGEST)),
        lte(bonusAward.fromDay, plusDays(last(those.map((a) => a.span.to)), LONGEST)),
      ),
    );
  for (const r of rows) {
    const id = `${r.programId}:${r.driverId}`;
    out.set(id, [...(out.get(id) ?? []), r]);
  }
  return out;
}

// Calendar periods are worked out whole; of pay periods, each driver's own
// that touch the span.
// decided: bonuses the office decided on. They are worked out for whoever they
// were for, also when the program would no longer mean that driver, and over
// the days that were decided.
export async function workOutBonuses<P extends Runs>(
  db: Db,
  asked: Asked<P>[],
  crew: CrewMember[],
  now: Date,
  decided: ReadonlySet<string> = new Set(),
): Promise<Due<P>[]> {
  // Programs that read the same records together, so that one by the year
  // doesn't make those by the month read a year.
  const groups = new Map<string, Asked<P>[]>();
  for (const a of asked) {
    const { pay } = needsOfRules(a.program.versions.map((v) => v.rules));
    const key = `${a.program.period}:${pay}`;
    groups.set(key, [...(groups.get(key) ?? []), a]);
  }
  const out: Due<P>[] = [];
  if (!crew.length) return out;
  for (const [key, group] of groups)
    out.push(
      ...(key.startsWith("event:")
        ? await workOutEvents(db, group, crew, now, decided)
        : await workOutPeriods(db, group, crew, now, decided)),
    );
  return out;
}

async function workOutEvents<P extends Runs>(
  db: Db,
  asked: Asked<P>[],
  crew: CrewMember[],
  now: Date,
  decided: ReadonlySet<string>,
): Promise<Due<P>[]> {
  const out: Due<P>[] = [];
  const rules = asked.flatMap((a) => a.program.versions.map((v) => v.rules));
  const facts = await factsOf(db, crew, around(asked.map((a) => a.span)), needsOfRules(rules), now);
  const referred = rules.some((r) => r.event?.on === "referral") ? await referredBy(db, crew) : new Map();
  const withDecisions = new Set([...decided].map((id) => id.split(":", 2).join(":")));
  for (const { program, span } of asked)
    for (const driver of crew) {
      const ask = {
        versions: program.versions,
        // An installment may come due after the program's last day.
        runs: { from: program.startsOn, to: program.endsOn },
        span,
        driver,
        safety: facts.get(driver.id)?.safety ?? [],
        referred: referred.get(driver.id) ?? [],
      };
      const plain = eventsOf(ask);
      const has = new Set(plain.map((e) => e.key));
      const more = withDecisions.has(`${program.id}:${driver.id}`)
        ? eventsOf({ ...ask, anyone: true }).filter(
            (e) => !has.has(e.key) && decided.has(idOf(program.id, driver.id, e.key)),
          )
        : [];
      for (const e of [...plain, ...more])
        out.push({ program, driver, key: e.key, from: e.day, to: e.day, rules: e.rules, result: e.result });
    }
  return out;
}

async function workOutPeriods<P extends Runs>(
  db: Db,
  asked: Asked<P>[],
  crew: CrewMember[],
  now: Date,
  decided: ReadonlySet<string>,
): Promise<Due<P>[]> {
  const awards = await decidedPeriods(db, asked, crew);
  const jobs: Array<Omit<Due<P>, "result"> & { cut: Cut | null; employed: boolean }> = [];
  for (const { program, span } of asked) {
    const { period } = program;
    if (period === "event") continue;
    const calendar =
      period === "pay_period"
        ? []
        : periodsIn(period, later(span.from, program.startsOn), earlier(span.to, program.endsOn)).map(
            (p) => ({ ...p, cut: null }),
          );
    for (const driver of crew) {
      const done = awards.get(`${program.id}:${driver.id}`) ?? [];
      const periods =
        period === "pay_period"
          ? [
              ...payPeriodsIn(
                driver.schedule,
                span,
                { from: program.startsOn, to: program.endsOn },
                done.map((a) => ({ from: a.fromDay, to: a.toDay })),
              ),
              ...done
                .filter((a) => decided.has(idOf(program.id, driver.id, a.key)))
                .map((a) => ({ from: a.fromDay, to: a.toDay, cut: a.result.cut ?? null }))
                .filter((s) => overlaps(s, span)),
            ]
          : calendar;
      for (const p of periods) {
        const rules = rulesOn(program.versions, p.from)?.rules;
        if (!rules) continue;
        const key = periodKey(p.from);
        const { who } = rules;
        const employed =
          employedOn(driver, p.to) &&
          (who.minDaysEmployed === null ||
            driver.hiredOn === null ||
            daysBetween(driver.hiredOn, p.to) >= who.minDaysEmployed);
        if (!decided.has(idOf(program.id, driver.id, key)) && !(employed && meant(who, driver))) continue;
        jobs.push({ program, driver, key, ...p, rules, employed });
      }
    }
  }
  if (!jobs.length) return [];
  const needs = needsOfRules(jobs.map((j) => j.rules));
  const facts = await factsOf(db, crew, around(jobs), needs, now);
  return jobs.map(({ employed, cut, ...j }) => {
    const span = { from: j.from, to: j.to };
    const result = score(j.rules, factsIn(facts.get(j.driver.id) ?? NO_FACTS, span), j.driver, span, cut);
    return { ...j, result: employed ? result : withoutPay(result) };
  });
}

// Trips count by the driver's own day, so a period ends for each in their zone.
const isOver = (d: { to: string; driver: CrewMember }, now: Date) => d.to < today(d.driver.zone, now);

// How far back the review list looks when it isn't told: whole periods.
const BACK = { month: 3, quarter: 2, year: 1 } as const;
const DAYS_BACK = 100;
export function reviewFrom(period: Program["period"], day: string): string {
  if (period === "event" || period === "pay_period") return plusDays(day, -DAYS_BACK);
  let from = periodAt(period, day).from;
  for (let n = 0; n < BACK[period]; n++) from = periodAt(period, plusDays(from, -1)).from;
  return from;
}

export type Review = Omit<Due, "result" | "rules"> & {
  // Null: what a decision was for is no longer there, and it comes to 0.
  result: BonusResult | null;
  // to_review: worked out, and not decided. waiting: something is missing.
  // changed: a record changed since the office decided.
  status: "to_review" | "waiting" | "changed";
  award: AwardRow | null;
};

export const computedOf = (a: AwardRow) => (a.computed === null ? null : Number(a.computed));

// Everything that waits for the office: bonuses of periods that are over and
// of events that happened.
export async function review(
  db: Db,
  now: Date,
  only: { from?: string | undefined; programId?: string | undefined; driver?: CrewMember } = {},
): Promise<Review[]> {
  const day = today(await fleetZone(db), now);
  const programs = await listPrograms(db, only.programId);
  const asked = programs.flatMap((program) => {
    const from = only.from ?? reviewFrom(program.period, day);
    if (program.period === "event" || program.period === "pay_period")
      return [{ program, span: { from, to: day } }];
    // Whole periods that are over.
    const span = {
      from: periodAt(program.period, from).from,
      to: plusDays(periodAt(program.period, day).from, -1),
    };
    return span.from <= span.to ? [{ program, span }] : [];
  });
  if (!asked.length) return [];
  const since = asked.map((a) => a.span.from).reduce((a, b) => (a < b ? a : b));
  // An event keeps its key when a hire date is changed, and then falls on
  // another day: its decision counts whatever day that was made for.
  const events = asked.flatMap((a) => (a.program.period === "event" ? [a.program.id] : []));
  const awards = await db
    .select()
    .from(bonusAward)
    .where(
      and(
        isNull(bonusAward.undoneAt),
        inArray(
          bonusAward.programId,
          asked.map((a) => a.program.id),
        ),
        or(gte(bonusAward.toDay, since), events.length ? inArray(bonusAward.programId, events) : undefined),
        only.driver ? eq(bonusAward.driverId, only.driver.id) : undefined,
      ),
    );
  const keyOf = (a: AwardRow) => idOf(a.programId, a.driverId, a.key);
  const byKey = new Map(awards.map((a) => [keyOf(a), a]));
  const crew = only.driver ? [only.driver] : await crewOf(db);
  const due = await workOutBonuses(db, asked, crew, now, new Set(byKey.keys()));
  const out: Review[] = [];
  const seen = new Set<string>();
  for (const d of due) {
    const id = idOf(d.program.id, d.driver.id, d.key);
    seen.add(id);
    if (d.program.period !== "event" && !isOver(d, now)) continue;
    const award = byKey.get(id) ?? null;
    if (award) {
      if (computedOf(award) !== d.result.amount) out.push({ ...d, status: "changed", award });
    } else if (d.result.amount === null) out.push({ ...d, status: "waiting", award });
    else if (d.result.amount > 0) out.push({ ...d, status: "to_review", award });
  }
  // Decisions of these days whose bonus wasn't found there: gone, or, for an
  // event, on another day now.
  const left = awards.filter(
    (a) => !seen.has(keyOf(a)) && asked.some((x) => x.program.id === a.programId && a.fromDay >= x.span.from),
  );
  for (const { program } of asked) {
    const mine = left.filter((a) => a.programId === program.id);
    if (!mine.length) continue;
    const moved = program.period === "event" ? await bonusNow(db, program, mine, now, true) : new Map();
    for (const a of mine) {
      const driver = crew.find((d) => d.id === a.driverId);
      const result: BonusResult | null = moved.get(`${a.driverId}:${a.key}`)?.result ?? null;
      if (!driver || computedOf(a) === (result ? result.amount : 0)) continue;
      out.push({
        program,
        driver,
        key: a.key,
        from: a.fromDay,
        to: a.toDay,
        result,
        status: "changed",
        award: a,
      });
    }
  }
  return out.sort((a, b) => b.to.localeCompare(a.to) || a.program.name.localeCompare(b.program.name));
}

// One bonus as it is now, for a decision about it. Undefined: there is none.
export async function bonusNow(
  db: Db,
  program: Program,
  wanted: Array<{ driverId: string; key: string }>,
  now: Date,
  decided = false,
): Promise<Map<string, Due>> {
  const day = today(await fleetZone(db), now);
  const crew = await crewOf(db, [...new Set(wanted.map((w) => w.driverId))]);
  const asked: Array<{ program: Program; span: Span }> = [];
  if (program.period === "event") asked.push({ program, span: { from: program.startsOn, to: day } });
  else
    for (const key of new Set(wanted.map((w) => w.key))) {
      const from = /^period:(\d{4}-\d{2}-\d{2})$/.exec(key)?.[1];
      if (!from || Number.isNaN(Date.parse(from))) continue;
      if (from < program.startsOn || from > day) continue;
      if (program.period === "pay_period") {
        asked.push({ program, span: { from, to: from } });
        continue;
      }
      const period = periodAt(program.period, from);
      if (period.from === from && period.to < day) asked.push({ program, span: period });
    }
  const ids = new Set(wanted.map((w) => idOf(program.id, w.driverId, w.key)));
  const due: Due[] = [];
  // Each period by itself: they may lie far apart.
  for (const a of asked) due.push(...(await workOutBonuses(db, [a], crew, now, decided ? ids : undefined)));
  return new Map(
    due
      .filter((d) => ids.has(idOf(program.id, d.driver.id, d.key)))
      .filter((d) => program.period === "event" || isOver(d, now))
      .map((d) => [`${d.driver.id}:${d.key}`, d]),
  );
}

// The decisions that stand on a program's bonuses that touch a span.
export const awardsIn = (db: Db, programId: string, span: Span): Promise<AwardRow[]> =>
  db
    .select()
    .from(bonusAward)
    .where(
      and(
        isNull(bonusAward.undoneAt),
        eq(bonusAward.programId, programId),
        gte(bonusAward.toDay, span.from),
        lte(bonusAward.fromDay, span.to),
      ),
    );
