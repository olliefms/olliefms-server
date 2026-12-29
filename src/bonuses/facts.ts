import { and, arrayOverlaps, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  bonusExcuse,
  customer,
  document,
  driver,
  driverMeasure,
  driverReferral,
  driverSafetyRecord,
  facility,
  inspectionReport,
  load,
  loadStop,
  terminal,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { documentsOfLoads } from "../documents/evidence.js";
import { fleetZone } from "../fleet/common.js";
import { midnight } from "../fleet/days.js";
import { wallClockMs } from "../loads/time.js";
import { payBases } from "../payPlans/resolve.js";
import { payOf } from "../policy/trips.js";
import { tenantPaySchedule } from "../settlements/compute.js";
import type { PaySchedule } from "../settlements/schedule.js";
import { arrivalSeen, graceMinutes, minutesLate } from "../trips/lateness.js";
import { findTrips } from "../trips/store.js";
import {
  type BonusRules,
  basesOf,
  type DriverFacts,
  type Employee,
  measuresOf,
  monthsIn,
  plusDays,
  type Span,
  type TripFact,
} from "./rules.js";

// What the records say of drivers in a span of days, for src/bonuses/rules.ts
// to score. Trips count on the day they were delivered, in the driver's pay
// time zone, as on the pay statement.

type Db = Pick<Tx, "select">;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const PART = 1000;
const parts = <T>(all: T[]): T[][] =>
  Array.from({ length: Math.ceil(all.length / PART) }, (_, i) => all.slice(i * PART, (i + 1) * PART));
const localDay = (at: Date, zone: string) =>
  new Date(wallClockMs(at.getTime(), zone)).toISOString().slice(0, 10);

export type CrewMember = Employee & {
  zone: string;
  principalId: string | null;
  // Of the statement that pays them. Null: none is set.
  schedule: PaySchedule | null;
};

export const today = (zone: string, now = new Date()) => localDay(now, zone);

// The company's drivers, those who left included.
export async function crewOf(db: Db, ids?: string[]): Promise<CrewMember[]> {
  if (ids && !ids.length) return [];
  const home = await fleetZone(db);
  const rows = await db
    .select({
      id: driver.id,
      name: driver.name,
      classification: driver.classification,
      fleetId: driver.fleetId,
      hiredOn: driver.hiredOn,
      terminatedOn: driver.terminatedOn,
      archivedAt: driver.archivedAt,
      principalId: driver.principalId,
      through: driver.settlesThroughDriverId,
      tz: terminal.timezone,
    })
    .from(driver)
    .leftJoin(terminal, eq(terminal.id, driver.terminalId))
    .where(ids ? inArray(driver.id, ids) : undefined)
    .orderBy(driver.name, driver.id);
  const bases = await payBases(db, [
    ...new Set(rows.flatMap((d) => (d.through ? [d.id, d.through] : [d.id]))),
  ]);
  const company = await tenantPaySchedule(db);
  return rows.map(({ archivedAt, tz, through, ...d }) => ({
    ...d,
    schedule: bases.get(through ?? d.id)?.schedule ?? company,
    payPlanId: bases.get(d.id)?.plan?.id ?? null,
    zone: tz ?? home,
    archivedOn: archivedAt && localDay(archivedAt, tz ?? home),
  }));
}

// The drivers each of these referred.
export async function referredBy(db: Db, crew: CrewMember[]): Promise<Map<string, CrewMember[]>> {
  const out = new Map<string, CrewMember[]>();
  const rows = await db.select().from(driverReferral);
  if (!rows.length) return out;
  const wanted = new Set(crew.map((d) => d.id));
  const mine = rows.filter((r) => wanted.has(r.referredBy));
  const hires = new Map(
    (
      await crewOf(
        db,
        mine.map((r) => r.driverId),
      )
    ).map((d) => [d.id, d]),
  );
  for (const r of mine) {
    const hire = hires.get(r.driverId);
    if (hire) out.set(r.referredBy, [...(out.get(r.referredBy) ?? []), hire]);
  }
  return out;
}

export type Needs = {
  trips: boolean;
  stops: boolean;
  papers: boolean;
  inspections: boolean;
  pay: boolean;
  safety: boolean;
  measures: boolean;
  // How many days before a period its safety record is read from.
  lookback: number;
};
export function needsOfRules(all: BonusRules[]): Needs {
  const m = new Set(all.flatMap((r) => [...measuresOf(r)]));
  const pays = new Set(all.flatMap((r) => [...basesOf(r)]));
  const measured = all.some((r) => r.event === null);
  return {
    trips: measured,
    stops: m.has("on_time_percent") || m.has("loads") || m.has("paperwork_percent"),
    papers: m.has("paperwork_percent"),
    inspections: m.has("inspections_percent"),
    pay: pays.has("percent"),
    safety:
      all.some((r) => r.event?.on === "clean_inspection") ||
      (
        [
          "preventable_accidents",
          "violations",
          "failed_inspections",
          "complaints",
          "clean_inspections",
        ] as const
      ).some((x) => m.has(x)),
    measures: (
      ["fuel_mpg", "idle_percent", "speeding_events", "hard_braking_events", "safety_score"] as const
    ).some((x) => m.has(x)),
    lookback: Math.max(0, ...all.flatMap((r) => r.musts.map((x) => x.days ?? 0))),
  };
}

type Stop = {
  id: string;
  tripId: string;
  loadId: string;
  type: string;
  name: string;
  planned: Date | null;
  grace: number;
  arrival: Date | null;
  departure: Date | null;
};

async function stopsOf(db: Db, tripIds: string[]): Promise<Map<string, Stop[]>> {
  const out = new Map<string, Stop[]>();
  for (const ids of parts(tripIds)) {
    const rows = await db
      .select({
        id: tripStop.id,
        tripId: tripStop.tripId,
        loadId: loadStop.loadId,
        type: loadStop.type,
        name: sql<string>`coalesce(${tripStop.label}, ${loadStop.label}, ${facility.name})`,
        start: loadStop.appointmentStart,
        end: loadStop.appointmentEnd,
        grace: graceMinutes,
        arrival: tripStop.actualArrival,
        departure: tripStop.actualDeparture,
      })
      .from(tripStop)
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .innerJoin(load, eq(load.id, loadStop.loadId))
      .innerJoin(customer, eq(customer.id, load.customerId))
      .innerJoin(facility, eq(facility.id, loadStop.facilityId))
      .where(and(inArray(tripStop.tripId, ids), isNull(tripStop.skippedAt)))
      .orderBy(tripStop.tripId, tripStop.position);
    for (const { start, end, ...r } of rows)
      out.set(r.tripId, [...(out.get(r.tripId) ?? []), { ...r, planned: end ?? start }]);
  }
  return out;
}

// When paperwork that can prove each load's delivery came in: PODs, and BOLs
// for the customers that take one.
type Paper = { type: string; at: number };
async function paperwork(db: Db, loadIds: string[]): Promise<Map<string, Paper[]>> {
  const out = new Map<string, Paper[]>();
  for (const ids of parts(loadIds)) {
    const [papers, terms] = [
      await documentsOfLoads(db, ids),
      new Map(
        (
          await db
            .select({ id: load.id, podFromBol: customer.podFromBol })
            .from(load)
            .innerJoin(customer, eq(customer.id, load.customerId))
            .where(inArray(load.id, ids))
        ).map((r) => [r.id, r.podFromBol]),
      ),
    ];
    const wanted = [...papers.entries()].flatMap(([loadId, docs]) => {
      const those = docs.filter((d) => d.type === "pod" || (d.type === "bol" && terms.get(loadId)));
      return those.map((d) => ({ loadId, id: d.id, type: d.type }));
    });
    for (const some of parts(wanted)) {
      const at = new Map(
        (
          await db
            .select({ id: document.id, at: document.createdAt })
            .from(document)
            .where(
              inArray(
                document.id,
                some.map((d) => d.id),
              ),
            )
        ).map((r) => [r.id, r.at]),
      );
      for (const { loadId, id, type } of some) {
        const when = at.get(id);
        if (when) out.set(loadId, [...(out.get(loadId) ?? []), { type, at: when.getTime() }]);
      }
    }
  }
  return out;
}

export async function factsOf(
  db: Db,
  crew: CrewMember[],
  span: Span,
  needs: Needs,
  now = new Date(),
): Promise<Map<string, DriverFacts>> {
  const facts = new Map<string, DriverFacts>(
    crew.map((d) => [d.id, { trips: [], safety: [], measures: [] }]),
  );
  if (!crew.length) return facts;
  const ids = crew.map((d) => d.id);
  const byId = new Map(crew.map((d) => [d.id, d]));

  if (needs.trips) {
    const rows = await db
      .select({
        id: trip.id,
        number: trip.tripNumber,
        driverId: trip.driverId,
        coDriverId: trip.coDriverId,
        startedAt: trip.startedAt,
        deliveredAt: trip.deliveredAt,
        completedAt: trip.completedAt,
        loaded: trip.loadedMiles,
        deadhead: trip.deadheadMiles,
      })
      .from(trip)
      .where(
        and(
          or(inArray(trip.driverId, ids), inArray(trip.coDriverId, ids)),
          isNull(trip.cancelledAt),
          isNotNull(trip.deliveredAt),
          // A day more on both sides, for any time zone; sorted out below.
          gte(trip.deliveredAt, new Date(midnight(span.from, "UTC") - DAY)),
          lt(trip.deliveredAt, new Date(midnight(span.to, "UTC") + 2 * DAY)),
        ),
      )
      .orderBy(trip.deliveredAt, trip.id);
    const tripIds = rows.map((t) => t.id);
    const stops = needs.stops ? await stopsOf(db, tripIds) : new Map<string, Stop[]>();
    const excuses = new Map<string, string>();
    if (needs.stops)
      for (const some of parts([...stops.values()].flat()))
        for (const x of await db
          .select()
          .from(bonusExcuse)
          .where(
            inArray(
              bonusExcuse.tripStopId,
              some.map((s) => s.id),
            ),
          ))
          excuses.set(`${x.what}:${x.tripStopId}`, x.reason);
    const inBy = needs.papers
      ? await paperwork(db, [...new Set([...stops.values()].flat().map((s) => s.loadId))])
      : new Map<string, Paper[]>();
    // Who was in the truck of each report, and when it was signed.
    const reports = new Map<string, number[]>();
    if (needs.inspections) {
      const signed = await db
        .select({
          at: inspectionReport.inspectedAt,
          by: inspectionReport.driverId,
          crew: inspectionReport.driverIds,
        })
        .from(inspectionReport)
        .where(
          and(
            gte(inspectionReport.inspectedAt, new Date(midnight(span.from, "UTC") - 32 * DAY)),
            lt(inspectionReport.inspectedAt, new Date(midnight(span.to, "UTC") + 3 * DAY)),
            // One driver's page doesn't read the whole fleet's.
            crew.length <= PART
              ? or(inArray(inspectionReport.driverId, ids), arrayOverlaps(inspectionReport.driverIds, ids))
              : undefined,
          ),
        );
      for (const r of signed)
        for (const id of new Set([r.by, ...r.crew]))
          reports.set(id, [...(reports.get(id) ?? []), r.at.getTime()]);
    }
    const pay = new Map<string, number | null>();
    if (needs.pay)
      // At the full rates, before per diem took from them.
      for (const some of parts(tripIds))
        for (const t of await findTrips(db, some))
          for (const d of t.drivers) pay.set(`${t.id}:${d.id}`, payOf(t, { ...d, wagePercent: null }).total);

    for (const t of rows) {
      const ended = t.deliveredAt as Date;
      const mine = stops.get(t.id) ?? [];
      const deliveries = new Map<string, Stop>();
      for (const s of mine) if (s.type === "delivery" && s.departure) deliveries.set(s.loadId, s);
      const common: Omit<TripFact, "day" | "pay" | "inspected"> = {
        id: t.id,
        number: t.number,
        open: t.completedAt === null,
        miles: t.loaded === null || t.deadhead === null ? null : Number(t.loaded) + Number(t.deadhead),
        loads: deliveries.size,
        stops: mine.flatMap((s) =>
          s.planned && s.arrival && arrivalSeen({ actualArrival: s.arrival, actualDeparture: s.departure })
            ? [
                {
                  id: s.id,
                  name: s.name,
                  lateMinutes: minutesLate(s.planned, s.arrival, s.grace),
                  excused: excuses.get(`on_time:${s.id}`) ?? null,
                },
              ]
            : [],
        ),
        papers: [...deliveries.values()].map((s) => {
          const left = (s.departure as Date).getTime();
          // A BOL from before the truck got there was signed at the pickup.
          const there = (s.arrival ?? (s.departure as Date)).getTime();
          const at = (inBy.get(s.loadId) ?? [])
            .filter((d) => d.type === "pod" || d.at >= there)
            .reduce<number | null>((first, d) => (first === null || d.at < first ? d.at : first), null);
          // Said of any of the load's deliveries on this trip.
          const excuse = mine
            .filter((o) => o.type === "delivery" && o.loadId === s.loadId)
            .map((o) => excuses.get(`paperwork:${o.id}`))
            .find((r) => r !== undefined);
          return {
            stopId: s.id,
            name: s.name,
            hours: at === null ? null : Math.max(0, (at - left) / HOUR),
            since: (now.getTime() - left) / HOUR,
            excused: excuse ?? null,
          };
        }),
      };
      const began = (t.startedAt ?? ended).getTime() - DAY;
      for (const id of [t.driverId, t.coDriverId]) {
        const who = id ? byId.get(id) : undefined;
        if (!who) continue;
        const day = localDay(ended, who.zone);
        if (day < span.from || day > span.to) continue;
        facts.get(who.id)?.trips.push({
          ...common,
          day,
          pay: pay.get(`${t.id}:${who.id}`) ?? null,
          inspected: (reports.get(who.id) ?? []).some((at) => at >= began && at <= ended.getTime() + DAY),
        });
      }
    }
  }

  if (needs.safety)
    for (const r of await db
      .select()
      .from(driverSafetyRecord)
      .where(
        and(
          inArray(driverSafetyRecord.driverId, ids),
          isNull(driverSafetyRecord.voidedAt),
          gte(driverSafetyRecord.occurredOn, plusDays(span.from, -needs.lookback)),
          lte(driverSafetyRecord.occurredOn, span.to),
        ),
      )
      .orderBy(driverSafetyRecord.occurredOn, driverSafetyRecord.id))
      facts
        .get(r.driverId)
        ?.safety.push({ id: r.id, kind: r.kind, day: r.occurredOn, finding: r.finding, level: r.level });

  if (needs.measures)
    for (const r of await db
      .select()
      .from(driverMeasure)
      .where(and(inArray(driverMeasure.driverId, ids), inArray(driverMeasure.month, monthsIn(span)))))
      facts.get(r.driverId)?.measures.push({ month: r.month, measure: r.measure, value: Number(r.value) });
  return facts;
}
