import { and, eq, gt, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import { missingLoads } from "../carrierStatements/loads.js";
import { PARKED_LESS_MINUTES } from "../core/auth/deviceScopes.js";
import { type Reach, reachFilter } from "../core/auth/reach.js";
import { slowReporting } from "../core/auth/tabletStore.js";
import type { Db } from "../db/client.js";
import {
  checkCall,
  customer,
  driver,
  driverHours,
  expense,
  factoringSchedule,
  factoringScheduleInvoice,
  invoice,
  invoiceCollectionNote,
  invoiceLoad,
  load,
  loadRateItem,
  loadStop,
  maintenanceDefect,
  notificationAudience,
  paymentApplication,
  position,
  SERVICE_STOP_KINDS,
  settlement,
  settlementLine,
  trailer,
  trip,
  tripStop,
  truck,
} from "../db/schema/index.js";
import { documentsOfLoads, lacking } from "../documents/evidence.js";
import type { FeaturesOff } from "../features/catalog.js";
import { featuresOff } from "../features/store.js";
import { fleetZone } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { unfiledReturns } from "../ifta/due.js";
import { formatInZone } from "../loads/time.js";
import { dueItems } from "../maintenance/due.js";
import { type ComplianceItem, complianceItems } from "../notifications/jobs.js";
import { type Tunables, tenantTunables } from "../tenancy/settings.js";
import { deliveredAtOf } from "../trips/coverage.js";
import { dueOf } from "../trips/lateness.js";
import { grouped } from "../trips/planChanges.js";
import { waitingTrips } from "../trips/plans.js";
import { lateToOpen, pastDueMinutes } from "../trips/site.js";
import { stopsOf, type TripStopRecord } from "../trips/store.js";
import { certainlyLate } from "./certain.js";
import { dayOver, daysBetween } from "./days.js";
import { type HoursTrip, hoursShortfalls, type Shortfall } from "./hours.js";
import {
  type AttentionSection,
  type Candidate,
  type Facts,
  FIX_FEATURES,
  kindOn,
  type Ref,
  type Urgency,
} from "./kinds.js";
import {
  bankItems,
  billItems,
  bonusItems,
  statementsToSettle,
  tipItems,
  trailerItems,
  unsentInvoices,
} from "./office.js";
import { latestOf, pairedTablets, quietSince, type Tablet } from "./tablets.js";

// What needs attention, worked out from the records now (docs/STATE_MACHINES.md
// section 51). Each section is read in a few queries however many records
// there are, and says everything there is: who sees which item is
// src/policy/attention.ts's to decide.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type Ctx = {
  db: Db;
  now: Date;
  zone: string;
  // The fleet's date, and when it ends.
  today: string;
  dayEnds: number;
  tunables: Tunables;
  // Whether anyone who asked reads hours: planning is skipped when not.
  planHours: boolean;
  // Whose trips to read: no need to go through the whole fleet's for a driver.
  trips: Reach;
  off: FeaturesOff;
};

const minutesSince = (from: Date | number, now: Date) => Math.floor((now.getTime() - Number(from)) / MINUTE);

// Something to be done by a moment: now when it has come or comes within four
// hours, today when it comes before the fleet's day is out.
const byWhen = (at: number, ctx: Ctx): Urgency =>
  at <= ctx.now.getTime() + 4 * HOUR ? "now" : at < ctx.dayEnds ? "today" : "soon";

// ---- trips ----

const stopName = (s: TripStopRecord) => s.label ?? s.loadStop?.label ?? s.place.name;

const stopFacts = (s: TripStopRecord): Facts => {
  const at = (d: Date | null) => (d ? formatInZone(d, s.zone) : null);
  return {
    stopId: s.id,
    loadStopId: s.loadStopId,
    stopName: stopName(s),
    stopType: s.type,
    appointmentStart: at(s.plannedStart),
    appointmentEnd: at(s.plannedEnd),
  };
};

// Where a trip has got to: the stop the truck is at, and those still to come.
// A stop passed over with no times recorded is behind it.
export function progress(stops: TripStopRecord[]) {
  const live = stops.filter((s) => s.skippedAt === null);
  const last = live.findLastIndex((s) => s.actualArrival !== null || s.actualDeparture !== null);
  const reached = live[last];
  return {
    at: reached?.actualArrival && !reached.actualDeparture ? reached : null,
    ahead: live.slice(last + 1),
  };
}

type TripFacts = HoursTrip & {
  tripNumber: string;
  status: string;
  driverId: string | null;
  coDriverId: string | null;
  crewSince: Date;
  dispatchedAt: Date | null;
  unitNumber: string | null;
};

async function openTrips(db: Db, reach: Reach): Promise<TripFacts[]> {
  const rows = await db
    .select({
      id: trip.id,
      tripNumber: trip.tripNumber,
      status: trip.status,
      updatedAt: trip.updatedAt,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      crewSince: trip.crewSince,
      truckId: trip.truckId,
      dispatchedAt: trip.dispatchedAt,
      unitNumber: truck.unitNumber,
    })
    .from(trip)
    .leftJoin(truck, eq(truck.id, trip.truckId))
    .where(
      and(
        inArray(trip.status, ["planned", "assigned", "dispatched", "in_transit"]),
        reachFilter<SQL | undefined>(reach, {
          all: () => undefined,
          nothing: () => sql`false`,
          driver: (id) => or(eq(trip.driverId, id), eq(trip.coDriverId, id)),
          truck: (id) => eq(trip.truckId, id),
        }),
      ),
    );
  const byTrip = new Map<string, TripStopRecord[]>();
  for (const s of await stopsOf(
    db,
    rows.map((r) => r.id),
  )) {
    const list = byTrip.get(s.tripId);
    if (list) list.push(s);
    else byTrip.set(s.tripId, [s]);
  }
  return rows.map((r) => ({
    ...r,
    driverIds: [r.driverId, r.coDriverId].filter((d): d is string => d !== null),
    stops: byTrip.get(r.id) ?? [],
  }));
}

// When each trip under way was last heard of: a position of its truck or
// drivers, a check call, hours a driver entered, a stop time or its dispatch.
// `quiet`: from when silence counts, which a driver alone on a ten-hour rest
// puts off until it is over.
type Heard = { last: Date; quiet: Date; resting: Date | null };
async function lastHeard(db: Db, trips: TripFacts[]): Promise<Map<string, Heard>> {
  const out = new Map<string, Heard>();
  if (!trips.length) return out;
  const reports = await db
    .select({
      id: trip.id,
      at: sql<string | Date | null>`greatest(
        (select max(p.recorded_at) from ${position} p where p.truck_id = ${trip}.truck_id),
        (select max(p.recorded_at) from ${position} p where p.driver_id = ${trip}.driver_id),
        (select max(p.recorded_at) from ${position} p where p.driver_id = ${trip}.co_driver_id),
        (select max(c.recorded_at) from ${checkCall} c where c.trip_id = ${trip}.id),
        (select max(h.as_of) from ${driverHours} h where h.driver_id in (${trip}.driver_id, ${trip}.co_driver_id)))`,
      resting: sql<string | Date | null>`(select case when h.status in ('off_duty', 'sleeper')
          then coalesce(h.resting_since, h.as_of) + interval '10 hours' end
        from ${driverHours} h where h.driver_id = ${trip}.driver_id and ${trip}.co_driver_id is null
        order by h.as_of desc, h.id desc limit 1)`,
    })
    .from(trip)
    .where(
      inArray(
        trip.id,
        trips.map((t) => t.id),
      ),
    );
  const reported = new Map(reports.map((r) => [r.id, r]));
  for (const t of trips) {
    const times = [
      reported.get(t.id)?.at,
      t.dispatchedAt,
      ...t.stops.flatMap((s) => [s.actualArrival, s.actualDeparture]),
    ].flatMap((at) => (at ? [new Date(at).getTime()] : []));
    if (!times.length) continue;
    const last = Math.max(...times);
    const resting = reported.get(t.id)?.resting;
    const quiet = Math.max(last, resting ? new Date(resting).getTime() : 0);
    out.set(t.id, {
      last: new Date(last),
      quiet: new Date(quiet),
      resting: resting ? new Date(resting) : null,
    });
  }
  return out;
}

// Since when a dispatched trip has been the truck's work: `lead` before its
// first appointment, or its first recorded stop time if that came sooner, and
// never before its dispatch. The same however far it has got since. Null: with
// no appointment and no time, nobody knows.
export function workSince(
  t: { dispatchedAt: Date | null; stops: TripStopRecord[] },
  lead: number,
): Date | null {
  const live = t.stops.filter((s) => s.skippedAt === null);
  const due = live.map(dueOf).find((d) => d !== null);
  const times = live
    .flatMap((s) => [s.actualArrival, s.actualDeparture])
    .flatMap((d) => (d ? [d.getTime()] : []));
  if (due) times.push(due.getTime() - lead);
  return times.length ? new Date(Math.max(t.dispatchedAt?.getTime() ?? 0, Math.min(...times))) : null;
}

// So long before its first stop a trip with truck and driver should be dispatched.
const DISPATCH_BEFORE = 4 * HOUR;

async function tripItems(ctx: Ctx): Promise<Candidate[]> {
  const { db, now, tunables } = ctx;
  const trips = await openTrips(db, ctx.trips);
  const driverIds = [...new Set(trips.flatMap((t) => t.driverIds))];
  const names = new Map(
    driverIds.length
      ? (
          await db
            .select({ id: driver.id, name: driver.name })
            .from(driver)
            .where(inArray(driver.id, driverIds))
        ).map((d) => [d.id, d.name])
      : [],
  );
  const underWay = (t: TripFacts) => t.status === "dispatched" || t.status === "in_transit";
  const threshold = tunables.attentionSilentMinutes * MINUTE;
  const silentOnes = trips.filter((t) => {
    const { at, ahead } = progress(t.stops);
    const next = ahead[0];
    if (!underWay(t) || at || !next) return false;
    // A trip sent out ahead of time is not expected to report until it is
    // nearly due somewhere.
    const due = dueOf(next);
    return t.status === "in_transit" || (due !== null && due.getTime() <= now.getTime() + threshold);
  });
  // The trips under way that have begun, or nearly, and since when.
  const started = new Map<TripFacts, Date>();
  for (const t of trips) {
    const from = underWay(t) ? workSince(t, threshold) : null;
    if (from && from <= now) started.set(t, from);
  }
  // One who sees only their own trips can't tell which other trucks have work.
  const tablets = ctx.trips.kind === "all" ? await pairedTablets(db) : [];
  const tabletsOf = new Map<string, Tablet[]>();
  for (const t of tablets) tabletsOf.set(t.truckId, [...(tabletsOf.get(t.truckId) ?? []), t]);
  const heard = await lastHeard(db, [
    ...new Set([...silentOnes, ...[...started.keys()].filter((t) => t.truckId && tabletsOf.has(t.truckId))]),
  ]);
  const listens = new Set(silentOnes.map((t) => t.id));
  // A parked truck whose tablet reports less often off its charger is not
  // silent until it has missed two reports.
  const slowest = 2 * PARKED_LESS_MINUTES * MINUTE;
  const slow =
    threshold < slowest
      ? await slowReporting(
          db,
          silentOnes.flatMap((t) => t.truckId ?? []),
        )
      : new Set<string | null>();
  // Late, one item a trip: the first stop it misses. The later ones follow from it.
  const lateOf = (t: TripFacts) => {
    for (const s of progress(t.stops).ahead) {
      const due = dueOf(s);
      if (!due) continue;
      const passed = minutesSince(due, now);
      const opens = lateToOpen(s);
      const minutes = Math.max(passed, pastDueMinutes(s) ?? 0);
      if ((minutes > s.grace.minutes && minutes >= tunables.runningLateMinutes) || opens !== null)
        return { s, due, passed, minutes, opens };
    }
    return undefined;
  };
  // Whoever is on a trip under way can't be sent on another yet.
  const busy = new Map<string, string>();
  for (const t of trips.filter(underWay)) {
    for (const id of [...t.driverIds, t.truckId]) if (id) busy.set(id, t.id);
  }
  const free = (t: TripFacts) => [...t.driverIds, t.truckId].every((id) => !id || !busy.has(id));
  const plannable = trips.filter((t) => {
    if (lateOf(t)) return false;
    const next = progress(t.stops).ahead.find((s) => s.plannedStart !== null);
    const start = next?.plannedStart?.getTime();
    return (
      underWay(t) || (t.status === "assigned" && start !== undefined && start <= now.getTime() + 2 * DAY)
    );
  });
  const shortfalls: Map<string, Shortfall> = ctx.planHours
    ? await hoursShortfalls(db, plannable, now)
    : new Map();
  const certain = await certainlyLate(db, plannable, now, tunables.runningLateMinutes);

  const out: Candidate[] = [];
  const rebook = (s: TripStopRecord) => (s.loadStopId ? (["loads.updateStop"] as const) : []);
  // Before dispatch no times are recorded: a driver has nothing to do yet.
  const officeOnly = (t: TripFacts): Pick<Candidate, "officeOnly"> =>
    underWay(t) ? {} : { officeOnly: ["trips.updateStop"] };
  for (const t of trips) {
    const { at, ahead } = progress(t.stops);
    type Said = Pick<
      Candidate,
      "kind" | "key" | "urgency" | "dueAt" | "facts" | "fixes" | "officeOnly" | "alone"
    >;
    const itemOf = (c: Said, stop: TripStopRecord, reads: Candidate["reads"] = []): Candidate => {
      const related: Ref[] = [];
      if (t.truckId) related.push({ type: "truck", id: t.truckId, label: t.unitNumber ?? "" });
      for (const id of t.driverIds) related.push({ type: DRIVER_KIND, id, label: names.get(id) ?? "" });
      if (stop.loadStop)
        related.push({ type: "load", id: stop.loadStop.loadId, label: stop.loadStop.loadNumber });
      return {
        ...c,
        subject: { type: "trip", id: t.id, label: t.tripNumber },
        related,
        owners: { driverProfileIds: t.driverIds, truckId: t.truckId },
        reads: ["trip", "stops", ...reads],
      };
    };
    const add = (...said: Parameters<typeof itemOf>) => void out.push(itemOf(...said));

    if (t.status === "planned") {
      const first = ahead.find((s) => s.plannedStart !== null);
      const start = first?.plannedStart?.getTime();
      if (!first || start === undefined) continue;
      if (start > now.getTime() + tunables.attentionPickupHours * HOUR) continue;
      add(
        {
          kind: "trip_unassigned",
          key: `trip_unassigned:${t.id}`,
          urgency: byWhen(start, ctx),
          dueAt: new Date(start),
          facts: {
            ...stopFacts(first),
            missing: [
              ...(t.truckId ? [] : (["truck"] as const)),
              ...(t.driverId ? [] : ([DRIVER_KIND] as const)),
            ],
          },
          fixes: ["trips.update", "trips.cancel"],
        },
        first,
      );
      continue;
    }

    const late = lateOf(t);
    if (late) {
      add(
        {
          kind: "trip_late",
          key: `trip_late:${late.s.id}`,
          urgency: "now",
          dueAt: late.due,
          facts: {
            ...stopFacts(late.s),
            basis: late.passed >= 0 ? "passed" : "eta",
            minutesLate: late.minutes,
            eta: late.s.eta ? formatInZone(late.s.eta, late.s.zone) : null,
            opensAt: late.opens === null ? null : formatInZone(new Date(late.opens), late.s.zone),
          },
          fixes: [
            ...(underWay(t)
              ? (["checkCalls.create"] as const)
              : free(t)
                ? (["trips.dispatch"] as const)
                : []),
            "trips.updateStop",
            ...rebook(late.s),
            "trips.update",
          ],
          ...officeOnly(t),
        },
        late.s,
      );
    } else {
      // Not late by what was said, but the drivers' hours don't get there, or
      // nobody's would. Hours entered say more, to whoever may read them.
      const expected = (
        found: { stopId: string; lateBy: number } | undefined,
        basis: "plan" | "best_case",
        say: (s: TripStopRecord, facts: Facts) => Pick<Candidate, "kind" | "facts" | "fixes" | "reads">,
      ): Candidate | undefined => {
        const s = found && ahead.find((x) => x.id === found.stopId);
        const due = s && dueOf(s);
        if (!found || !s || !due) return undefined;
        const { reads, ...said } = say(s, { ...stopFacts(s), basis });
        return itemOf(
          {
            ...said,
            key: `${said.kind}:${s.id}`,
            urgency: underWay(t) || byWhen(due.getTime(), ctx) === "now" ? "now" : "today",
            dueAt: due,
            ...officeOnly(t),
          },
          s,
          reads,
        );
      };
      const never = certain.get(t.id);
      const nobody = expected(never, "best_case", (s, facts) => ({
        kind: "trip_late",
        // The least it will be.
        facts: {
          ...facts,
          minutesLate: Math.floor((never?.lateBy ?? 0) / MINUTE),
          eta: null,
          opensAt: null,
        },
        // Where no hours are enough, entering them puts nothing right.
        fixes: [
          ...(underWay(t) ? (["checkCalls.create"] as const) : []),
          "trips.update",
          ...rebook(s),
          "trips.updateStop",
        ],
        reads: never?.seen ? ["positions"] : [],
      }));
      const short = shortfalls.get(t.id);
      const planned = expected(short, "plan", (s, facts) => {
        const late = {
          ...facts,
          minutesLate: Math.ceil((short?.lateBy ?? 0) / MINUTE),
          hoursEstimated: short?.estimated ?? false,
        };
        return {
          kind: short?.rest ? "trip_hours_short" : "trip_late",
          facts: short?.rest
            ? { ...late, rest: short.rest, splitHelps: short.splitHelps }
            : { ...late, eta: null, opensAt: null },
          fixes: ["trips.update", "hos.hours.create", ...rebook(s)],
          reads: ["hours"],
        };
      });
      if (planned) out.push(nobody ? { ...planned, otherwise: nobody } : planned);
      else if (nobody) out.push(nobody);
    }

    if (at?.actualArrival && underWay(t) && SERVICE_STOP_KINDS.includes(at.type)) {
      // A truck that came early waits on its own time until the appointment.
      const from = Math.max(at.actualArrival.getTime(), at.plannedStart?.getTime() ?? 0);
      const held = minutesSince(from, now);
      const over = held - tunables.attentionFreeMinutes;
      if (over >= 0) {
        add(
          {
            kind: "trip_held",
            key: `trip_held:${at.id}`,
            urgency: "now",
            dueAt: new Date(from + tunables.attentionFreeMinutes * MINUTE),
            facts: { ...stopFacts(at), minutesHeld: held, minutesOver: over },
            fixes: ["trips.updateStop", "checkCalls.create"],
          },
          at,
        );
      }
    }

    const word = listens.has(t.id) ? heard.get(t.id) : undefined;
    const next = ahead[0];
    const wait = slow.has(t.truckId) ? slowest : threshold;
    if (word && next && now.getTime() - word.quiet.getTime() >= wait) {
      const { last, quiet } = word;
      const due = dueOf(next)?.getTime();
      const long = now.getTime() - quiet.getTime() >= 2 * wait;
      add(
        {
          kind: "trip_silent",
          key: `trip_silent:${t.id}`,
          urgency: long || (due !== undefined && byWhen(due, ctx) === "now") ? "now" : "today",
          dueAt: new Date(quiet.getTime() + wait),
          facts: {
            ...stopFacts(next),
            lastReportAt: last.toISOString(),
            minutesSilent: minutesSince(last, now),
            ...tabletFacts(latestOf(tabletsOf.get(t.truckId ?? "") ?? [])),
          },
          fixes: ["checkCalls.create", "trips.updateStop"],
        },
        next,
      );
    }

    // Nearly time to go. A yard it starts from has no appointment.
    const first = ahead.find((s) => s.eta ?? s.plannedStart);
    const starts = first && (first.eta ?? first.plannedStart);
    if (t.status === "assigned" && starts && starts.getTime() < now.getTime() + DISPATCH_BEFORE && free(t)) {
      add(
        {
          kind: "trip_dispatch_due",
          key: `trip_dispatch_due:${t.id}`,
          urgency: "now",
          dueAt: starts,
          facts: stopFacts(first),
          fixes: ["trips.dispatch", "trips.update"],
          alone: true,
        },
        first,
      );
    }
  }

  // Tablets gone quiet.
  const working = new Map([...started.keys()].map((t) => [t.truckId, t]));
  for (const tablet of tablets) {
    const t = working.get(tablet.truckId);
    // Not while the trip's driver, alone, is on a ten-hour rest.
    const from = t
      ? new Date(Math.max(started.get(t)?.getTime() ?? 0, heard.get(t.id)?.resting?.getTime() ?? 0))
      : null;
    const spokenFor =
      from !== null &&
      tabletsOf
        .get(tablet.truckId)
        ?.some((o) => o.id !== tablet.id && !quietSince(o, from, tunables.attentionSilentMinutes, now));
    const atWork = t && !spokenFor;
    const since = quietSince(tablet, atWork ? from : null, tunables.attentionSilentMinutes, now);
    if (!since) continue;
    const related: Ref[] = [{ type: "truck", id: tablet.truckId, label: tablet.unitNumber }];
    if (atWork) {
      related.push({ type: "trip", id: t.id, label: t.tripNumber });
      for (const id of t.driverIds) related.push({ type: DRIVER_KIND, id, label: names.get(id) ?? "" });
    }
    out.push({
      kind: "tablet_silent",
      key: `tablet_silent:${tablet.id}`,
      urgency: atWork ? "today" : "soon",
      dueAt: since,
      subject: { type: "device", id: tablet.id, label: tablet.name },
      related,
      ...(atWork ? { owners: { driverProfileIds: t.driverIds, truckId: t.truckId } } : {}),
      facts: tabletFacts(tablet),
      reads: ["device"],
      // Calling the driver comes first: most often it only needs its power back.
      fixes: [
        ...(atWork ? (["checkCalls.create"] as const) : []),
        "devices.createPairingCode",
        "devices.revoke",
      ],
      ...(atWork ? { unless: `trip_silent:${t.id}` } : {}),
    });
  }
  return out;
}

const tabletFacts = (t: Tablet | undefined): Facts =>
  t
    ? {
        tabletSeenAt: t.seenAt?.toISOString() ?? null,
        tabletOnPower: t.onPower,
        tabletBatteryPercent: t.batteryPercent,
        tabletUnsent: t.unsent,
      }
    : {};

// ---- loads and what is ready to bill ----

type LoadFacts = {
  id: string;
  loadNumber: string;
  kind: string;
  status: string;
  cancelReason: string | null;
  cancelledAt: Date | null;
  createdAt: Date;
  customerId: string;
  customerName: string;
  requiredDocuments: string[];
  podFromBol: boolean;
};

const loadCandidate = (
  l: Pick<LoadFacts, "id" | "loadNumber" | "customerId" | "customerName">,
): Pick<Candidate, "subject" | "related" | "reads"> => ({
  subject: { type: "load", id: l.id, label: l.loadNumber },
  related: [{ type: "customer", id: l.customerId, label: l.customerName }],
  reads: ["load"],
});

// Those of these loads with any stop on a trip not cancelled.
async function onLiveTrips(db: Db, loadIds: string[]): Promise<Set<string>> {
  if (!loadIds.length) return new Set();
  const rows = await db
    .selectDistinct({ id: loadStop.loadId })
    .from(loadStop)
    .innerJoin(tripStop, eq(tripStop.loadStopId, loadStop.id))
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .where(and(inArray(loadStop.loadId, loadIds), isNull(trip.cancelledAt)));
  return new Set(rows.map((r) => r.id));
}

async function loadItems(ctx: Ctx, want: ReadonlySet<AttentionSection>): Promise<Candidate[]> {
  const { db, now, tunables } = ctx;
  const out: Candidate[] = [];
  // Open loads, and those cancelled as a TONU, which are billed for the fee.
  const loads: LoadFacts[] = await db
    .select({
      id: load.id,
      loadNumber: load.loadNumber,
      kind: load.kind,
      status: load.status,
      cancelReason: load.cancelReason,
      cancelledAt: load.cancelledAt,
      createdAt: load.createdAt,
      customerId: customer.id,
      customerName: customer.name,
      requiredDocuments: customer.requiredDocuments,
      podFromBol: customer.podFromBol,
    })
    .from(load)
    .innerJoin(customer, eq(customer.id, load.customerId))
    .where(or(eq(load.status, "open"), and(eq(load.status, "cancelled"), eq(load.cancelReason, "tonu"))));
  const freight = loads.filter((l) => l.status === "open" && l.kind === "freight");
  const delivered = await deliveredAtOf(
    db,
    freight.map((l) => l.id),
  );

  if (want.has("loads")) {
    const undelivered = new Map(freight.filter((l) => !delivered.get(l.id)).map((l) => [l.id, l]));
    // The first stop of each with no trip to make it: a pickup, or a later leg
    // nobody has planned. One skipped on a trip under way was somebody's choice.
    const carried = await onLiveTrips(db, [...undelivered.keys()]);
    const uncovered = undelivered.size
      ? await db
          .select({ stop: loadStop, loadId: loadStop.loadId })
          .from(loadStop)
          .where(
            and(
              inArray(loadStop.loadId, [...undelivered.keys()]),
              sql`${loadStop.appointmentStart} <= ${new Date(now.getTime() + tunables.attentionPickupHours * HOUR).toISOString()}::timestamptz`,
              sql`not exists (select 1 from ${tripStop} ts join ${trip} t on t.id = ts.trip_id
                where ts.load_stop_id = ${loadStop}.id and t.cancelled_at is null
                  and (ts.skipped_at is null or t.status <> 'completed'))`,
            ),
          )
          .orderBy(loadStop.appointmentStart, loadStop.id)
      : [];
    const said = new Set<string>();
    for (const { stop: s, loadId } of uncovered) {
      const l = undelivered.get(loadId);
      if (!l || !s.appointmentStart || said.has(loadId)) continue;
      said.add(loadId);
      out.push({
        ...loadCandidate(l),
        kind: "load_uncovered",
        key: `load_uncovered:${l.id}`,
        urgency: byWhen(s.appointmentStart.getTime(), ctx),
        dueAt: s.appointmentStart,
        facts: {
          loadStopId: s.id,
          stopType: s.type,
          appointmentStart: formatInZone(s.appointmentStart, s.timezone),
          appointmentEnd: s.appointmentEnd ? formatInZone(s.appointmentEnd, s.timezone) : null,
        },
        fixes: [
          "trips.create",
          "trips.update",
          "loads.updateStop",
          // Refused while any trip carries part of it.
          ...(carried.has(l.id) ? [] : (["loads.cancel"] as const)),
        ],
      });
    }
  }

  const done = loads.filter((l) => l.status === "cancelled" || l.kind !== "freight" || delivered.get(l.id));
  const totals = new Map(
    done.length
      ? (
          await db
            .select({
              id: loadRateItem.loadId,
              total: sql<string>`sum(${loadRateItem.amount})`,
              // A TONU is billed for its fee alone (assertEarned, src/invoices/store.ts).
              tonu: sql<boolean>`bool_or(${loadRateItem.type} = 'tonu')
                and not bool_or(${loadRateItem.type} in ('linehaul', 'fuel_surcharge'))`,
            })
            .from(loadRateItem)
            .where(
              inArray(
                loadRateItem.loadId,
                done.map((l) => l.id),
              ),
            )
            .groupBy(loadRateItem.loadId)
        ).map((r) => [r.id, { total: Number(r.total), tonu: r.tonu }])
      : [],
  );
  const papers = await documentsOfLoads(
    db,
    done
      .filter((l) => l.kind === "freight" && l.status === "open" && l.requiredDocuments.length)
      .map((l) => l.id),
  );
  for (const l of done) {
    const revenue = totals.get(l.id);
    const at = delivered.get(l.id) ?? l.cancelledAt ?? l.createdAt;
    const base = { ...loadCandidate(l), urgency: "today" as const, dueAt: at };
    const deliveredAt = delivered.get(l.id)?.toISOString();
    const facts: Facts = deliveredAt ? { deliveredAt } : {};
    const hauled = l.status === "open" && l.kind === "freight";
    const missing = hauled
      ? lacking(new Set((papers.get(l.id) ?? []).map((d) => d.type)), l.requiredDocuments, l.podFromBol)
      : [];
    const earns = !!revenue && revenue.total > 0 && (l.status === "open" || revenue.tonu);
    if (missing.length) {
      out.push({
        ...base,
        kind: "load_papers_missing",
        key: `load_papers_missing:${l.id}`,
        facts: { ...facts, missingDocuments: missing },
        fixes: ["documents.create"],
      });
    }
    // A TONU still at its booked rate has no fee to bill either.
    if (!earns) {
      out.push({
        ...base,
        kind: "load_rate_missing",
        key: `load_rate_missing:${l.id}`,
        facts,
        reads: ["load", "rates"],
        fixes: ["loads.update"],
      });
    }
    if (earns && !missing.length) {
      out.push({
        ...base,
        kind: "load_ready_to_invoice",
        key: `load_ready_to_invoice:${l.id}`,
        facts: { ...facts, amount: revenue.total },
        fixes: ["invoices.create"],
      });
    }
  }
  return out;
}

// ---- carriers' statements ----

// Delivered for a carrier that sends statements, and on none of them by the
// day it must have paid.
async function statementItems(ctx: Ctx): Promise<Candidate[]> {
  if (ctx.off.has("carrier_statements")) return [];
  const late = await missingLoads(ctx.db, ctx.now);
  return late.map((l) => ({
    ...loadCandidate(l),
    kind: "load_not_on_statement" as const,
    key: `load_not_on_statement:${l.id}`,
    urgency: "today" as const,
    dueAt: l.expectedBy,
    facts: { deliveredAt: l.doneAt.toISOString(), amount: l.quoted },
    reads: ["load" as const, "receivables" as const],
    fixes: ["carrierStatements.create" as const],
  }));
}

// ---- invoices ----

// From this many days past due an invoice can't wait for the end of the day.
const LONG_OVERDUE_DAYS = 30;

async function invoiceItems(ctx: Ctx): Promise<Candidate[]> {
  const { db, today } = ctx;
  const note = db
    .selectDistinctOn([invoiceCollectionNote.invoiceId], {
      invoiceId: invoiceCollectionNote.invoiceId,
      promisedOn: invoiceCollectionNote.promisedOn,
      followUpOn: invoiceCollectionNote.followUpOn,
    })
    .from(invoiceCollectionNote)
    .orderBy(
      invoiceCollectionNote.invoiceId,
      sql`${invoiceCollectionNote.createdAt} desc`,
      sql`${invoiceCollectionNote.id} desc`,
    )
    .as("note");
  const paid = db
    .select({
      invoiceId: paymentApplication.invoiceId,
      amount: sql<string>`sum(${paymentApplication.amount})`.as("applied_sum"),
      on: sql<string>`max(${paymentApplication.appliedOn})::text`.as("applied_last"),
    })
    .from(paymentApplication)
    .where(isNull(paymentApplication.reversedAt))
    .groupBy(paymentApplication.invoiceId)
    .as("paid");
  const rows = await db
    .select({
      id: invoice.id,
      number: invoice.invoiceNumber,
      dueOn: invoice.dueOn,
      total: invoice.total,
      balance: invoice.balance,
      customerId: customer.id,
      customerName: customer.name,
      promisedOn: note.promisedOn,
      followUpOn: note.followUpOn,
      paid: paid.amount,
      paidOn: paid.on,
    })
    .from(invoice)
    .innerJoin(customer, eq(customer.id, invoice.customerId))
    .leftJoin(note, eq(note.invoiceId, invoice.id))
    .leftJoin(paid, eq(paid.invoiceId, invoice.id))
    .where(
      and(
        isNull(invoice.voidedAt),
        sql`${invoice.balance} > 0`,
        sql`(${invoice.dueOn} < ${today}::date or ${paid.amount} > 0)`,
        // One a factor has bought is the factor's to collect.
        sql`not exists (select 1 from ${factoringScheduleInvoice} si
          join ${factoringSchedule} fs on fs.id = si.schedule_id
          where si.invoice_id = ${invoice}.id and si.rejected_at is null and fs.funded_on is not null
            and fs.factor_id = ${invoice}.factor_id)`,
      ),
    );
  const bills = new Map<string, Ref[]>();
  if (rows.length) {
    for (const r of await db
      .select({ invoiceId: invoiceLoad.invoiceId, id: load.id, number: load.loadNumber })
      .from(invoiceLoad)
      .innerJoin(load, eq(load.id, invoiceLoad.loadId))
      .where(
        inArray(
          invoiceLoad.invoiceId,
          rows.map((r) => r.id),
        ),
      )
      .orderBy(invoiceLoad.invoiceId, invoiceLoad.position)) {
      bills.set(r.invoiceId, [
        ...(bills.get(r.invoiceId) ?? []),
        { type: "load", id: r.id, label: r.number },
      ]);
    }
  }
  const out: Candidate[] = [];
  // Without receivables an invoice is paid or it is not: nobody notes who was
  // called, and a day once noted holds nothing back.
  const chased = !ctx.off.has("receivables");
  for (const r of rows) {
    if (!chased && r.dueOn >= today) continue;
    // Being chased already: nothing to do until the day set to look again, or
    // the day after the one it was promised for.
    const wait = r.followUpOn ? r.followUpOn > today : r.promisedOn !== null && r.promisedOn >= today;
    if (wait && chased) continue;
    const daysOver = daysBetween(r.dueOn, today);
    const short = chased && Number(r.paid ?? 0) > 0;
    const chase = chased && (r.followUpOn !== null || r.promisedOn !== null);
    out.push({
      kind: short ? "invoice_short_paid" : "invoice_overdue",
      key: `${short ? "invoice_short_paid" : "invoice_overdue"}:${r.id}`,
      urgency: chase || daysOver >= LONG_OVERDUE_DAYS ? "now" : "today",
      dueAt: dayOver(short && r.paidOn && r.paidOn < r.dueOn ? r.paidOn : r.dueOn, ctx.zone),
      subject: { type: "invoice", id: r.id, label: r.number },
      related: [{ type: "customer", id: r.customerId, label: r.customerName }, ...(bills.get(r.id) ?? [])],
      facts: {
        dueOn: r.dueOn,
        daysLeft: -daysOver,
        amount: Number(r.total),
        balance: Number(r.balance),
        amountPaid: Number(r.paid ?? 0),
        promisedOn: r.promisedOn,
        followUpOn: r.followUpOn,
      },
      // A payment that fell short shows what was paid.
      reads: short ? ["load", "rates"] : ["load"],
      fixes: [
        "payments.create",
        ...(short ? (["invoices.adjust"] as const) : (["invoices.send"] as const)),
        "invoices.recordPayment",
        "invoices.addCollectionNote",
      ],
    });
  }
  return out;
}

// ---- maintenance ----

async function maintenanceItems(ctx: Ctx): Promise<Candidate[]> {
  const { db, today, zone, tunables } = ctx;
  const out: Candidate[] = [];
  for (const i of await dueItems(db, {}, today, tunables)) {
    if (i.state === "ok") continue;
    const overdue = i.state === "overdue";
    // Due soon with the work booked is in hand.
    if (!overdue && i.openMaintenanceId) continue;
    out.push({
      kind: overdue ? "maintenance_overdue" : "maintenance_due_soon",
      key: `maintenance:${i.unitId}:${i.serviceId}`,
      urgency: !overdue ? "soon" : i.openMaintenanceId ? "today" : "now",
      dueAt: i.dueOn ? dayOver(i.dueOn, zone) : null,
      subject: { type: i.unitKind, id: i.unitId, label: i.unitNumber },
      related: [],
      facts: {
        serviceId: i.serviceId,
        serviceName: i.serviceName,
        category: i.category,
        dueOn: i.dueOn,
        daysLeft: i.daysLeft,
        milesLeft: i.milesLeft,
        engineHoursLeft: i.engineHoursLeft,
        maintenanceId: i.openMaintenanceId,
      },
      reads: ["maintenance"],
      fixes: i.openMaintenanceId ? ["maintenance.complete", "maintenance.update"] : ["maintenance.create"],
    });
  }
  const defects = await db
    .select({ row: maintenanceDefect, truckNumber: truck.unitNumber, trailerNumber: trailer.unitNumber })
    .from(maintenanceDefect)
    .leftJoin(truck, eq(truck.id, maintenanceDefect.truckId))
    .leftJoin(trailer, eq(trailer.id, maintenanceDefect.trailerId))
    .where(
      and(
        eq(maintenanceDefect.status, "open"),
        // A unit out of the fleet is nobody's work (dueItems leaves them out too).
        isNull(truck.archivedAt),
        isNull(trailer.archivedAt),
      ),
    );
  for (const { row, truckNumber, trailerNumber } of defects) {
    const unit: Ref = row.truckId
      ? { type: "truck", id: row.truckId, label: truckNumber ?? "" }
      : { type: "trailer", id: row.trailerId as string, label: trailerNumber ?? "" };
    out.push({
      kind: "defect_open",
      key: `defect_open:${row.id}`,
      urgency: row.unsafe ? "now" : "today",
      dueAt: row.reportedAt,
      subject: { type: "maintenance_defect", id: row.id, label: unit.label },
      related: [unit],
      facts: { category: row.category, description: row.description, unsafe: row.unsafe },
      reads: ["maintenance"],
      fixes: ["maintenance.create", "maintenance.defects.close"],
    });
  }
  return out;
}

// ---- compliance ----

const ITEM_OF: Record<string, NonNullable<Facts["item"]>> = {
  licenseExpiresOn: "license",
  medicalCardExpiresOn: "medical_card",
  inspectionDueOn: "annual_inspection",
  registrationExpiresOn: "registration",
  expiresOn: "record",
};

// How each kind of thing that runs out is read and renewed.
function paperOf(i: ComplianceItem): Pick<Candidate, "subject" | "related" | "reads" | "fixes"> {
  // The unit number, where the scan says "Truck 12".
  const label = i.subject.replace(/^(Truck|Trailer) /, "");
  switch (i.kind) {
    case "truck":
    case "trailer":
      return {
        subject: { type: i.kind, id: i.id, label },
        related: [],
        reads: ["asset"],
        fixes: [i.kind === "truck" ? "trucks.update" : "trailers.update"],
      };
    case "compliance_record": {
      const holder = i.record?.holder;
      return {
        subject: { type: "compliance_record", id: i.id, label: i.itemLabel },
        related: holder
          ? [
              {
                type: holder.kind === "carrier" ? "customer" : holder.kind,
                id: holder.id,
                label: holder.label,
              },
            ]
          : [],
        reads: ["compliance"],
        fixes: ["compliance.records.renew", "compliance.records.update"],
      };
    }
    default:
      return {
        subject: { type: DRIVER_KIND, id: i.id, label: i.subject },
        related: [],
        reads: [DRIVER_KIND],
        fixes: ["drivers.update"],
      };
  }
}

async function complianceSection(ctx: Ctx): Promise<Candidate[]> {
  const { db, today, zone } = ctx;
  const out: Candidate[] = [];
  const notice = Math.max(0, ...ctx.tunables.complianceNoticeDays);
  for (const i of await complianceItems(db)) {
    if (!i.expiresOn) continue;
    const daysLeft = daysBetween(today, i.expiresOn);
    if (daysLeft > notice) continue;
    const item = ITEM_OF[i.field] ?? "record";
    out.push({
      ...paperOf(i),
      kind: daysLeft < 0 ? "compliance_expired" : "compliance_expiring",
      key: `compliance:${i.id}:${item}`,
      urgency: daysLeft <= 0 ? "now" : daysLeft <= 7 ? "today" : "soon",
      dueAt: dayOver(i.expiresOn, zone),
      facts: {
        item,
        dueOn: i.expiresOn,
        daysLeft,
        ...(i.record
          ? { recordKind: i.record.kind, recordType: i.record.type, recordName: i.record.name }
          : {}),
      },
    });
  }
  return out;
}

// ---- trip changes ----

// How long a driver has to say they know of a change before the office is told.
const CONFIRM_MS = 10 * MINUTE;
// A driver whose own sign-in was last used longer ago has no app to answer in.
const APP_USED_MS = 30 * DAY;

async function unconfirmedItems(ctx: Ctx): Promise<Candidate[]> {
  const { db, now } = ctx;
  // Only somebody who changes trips can act on one.
  if (ctx.trips.kind !== "all") return [];
  const trips = await waitingTrips(db, "all", now);
  const waiting = trips.flatMap((t) => t.standings.map((s) => s.driver.id));
  if (!waiting.length) return [];
  const rows = await db
    .select({ id: driver.id })
    .from(driver)
    .innerJoin(notificationAudience, eq(notificationAudience.principalId, driver.principalId))
    .where(
      and(
        inArray(driver.id, waiting),
        gt(notificationAudience.refreshedAt, new Date(now.getTime() - APP_USED_MS)),
      ),
    );
  const reachable = new Set(rows.map((r) => r.id));
  const stops = grouped(
    await stopsOf(
      db,
      trips.map((t) => t.id),
    ),
    (s) => s.tripId,
  );
  const out: Candidate[] = [];
  for (const t of trips) {
    const next = progress(stops.get(t.id) ?? []).ahead[0];
    const due = next && dueOf(next)?.getTime();
    for (const s of t.standings) {
      if (!s.news || !reachable.has(s.driver.id)) continue;
      const waited = now.getTime() - s.news.since.getTime();
      if (waited < CONFIRM_MS) continue;
      out.push({
        kind: "trip_unconfirmed",
        key: `trip_unconfirmed:${t.id}:${s.driver.id}`,
        // One who may be driving to a trip that is not theirs, or to a stop
        // due soon, is called now.
        urgency:
          s.news.what !== "changed" || (due !== undefined && byWhen(due, ctx) === "now") ? "now" : "today",
        dueAt: new Date(s.news.since.getTime() + CONFIRM_MS),
        subject: { type: "trip", id: t.id, label: t.tripNumber },
        related: [{ type: DRIVER_KIND, id: s.driver.id, label: s.driver.name }],
        facts: { toConfirm: s.news.what, minutesWaiting: Math.floor(waited / MINUTE) },
        reads: ["trip"],
        fixes: ["trips.confirmFor"],
      });
    }
  }
  return out;
}

// ---- miles nobody has ----

// As far back as the office app's figures reach: 13 weeks and the 13 before.
const MILES_DAYS = 182;
const MOST_MILES = 500;
// The calculated ones come a little after the last stop's time does.
const MILES_WAIT = HOUR;

// Delivered trips lacking their loaded or empty miles: revenue per mile, fuel tax
// and bonuses lack them too. Not those an approved statement counts, whose miles
// can't be entered any more (assertNotSettled, src/settlements/lock.ts).
async function milesItems(ctx: Ctx): Promise<Candidate[]> {
  const { db, now } = ctx;
  // Only somebody who changes trips can enter them.
  if (ctx.trips.kind !== "all") return [];
  const rows = await db
    .select({
      id: trip.id,
      tripNumber: trip.tripNumber,
      deliveredAt: trip.deliveredAt,
      completedAt: trip.completedAt,
      loaded: trip.loadedMiles,
      deadhead: trip.deadheadMiles,
      truckId: trip.truckId,
      unitNumber: truck.unitNumber,
      driverId: trip.driverId,
      driverName: driver.name,
    })
    .from(trip)
    .leftJoin(truck, eq(truck.id, trip.truckId))
    .leftJoin(driver, eq(driver.id, trip.driverId))
    .where(
      and(
        isNull(trip.cancelledAt),
        or(isNull(trip.loadedMiles), isNull(trip.deadheadMiles)),
        gt(trip.deliveredAt, new Date(now.getTime() - MILES_DAYS * DAY)),
        lt(trip.deliveredAt, new Date(now.getTime() - MILES_WAIT)),
        sql`not exists (select 1 from ${settlementLine} sl join ${settlement} st on st.id = sl.settlement_id
          where sl.trip_id = ${trip}.id and st.approved_at is not null)`,
      ),
    )
    .orderBy(sql`${trip.deliveredAt} desc`, trip.id)
    .limit(MOST_MILES);
  // A closed relay leg's loaded miles wait for the statement that paid another leg its share of the
  // load (assertSharesNotSettled).
  const legs = rows.filter((t) => t.completedAt && t.loaded === null).map((t) => t.id);
  const held = new Set(
    legs.length
      ? (
          await db.execute<{ id: string }>(sql`
            select distinct mine.trip_id as id
            from ${tripStop} mine
            join ${loadStop} here on here.id = mine.load_stop_id
            join ${loadStop} there on there.load_id = here.load_id
            join ${tripStop} theirs on theirs.load_stop_id = there.id and theirs.trip_id <> mine.trip_id
            join ${settlementLine} sl on sl.trip_id = theirs.trip_id
              and sl.kind = 'trip_pay' and sl.detail->>'method' = 'percent'
            join ${settlement} st on st.id = sl.settlement_id and st.approved_at is not null
            where ${inArray(sql`mine.trip_id`, legs)}`)
        ).rows.map(({ id }) => id)
      : [],
  );
  const open = rows.filter((t) => t.deadhead === null || !held.has(t.id));
  return open.map((t) => ({
    kind: "trip_miles_missing",
    key: `trip_miles_missing:${t.id}`,
    urgency: "soon",
    dueAt: t.deliveredAt,
    subject: { type: "trip", id: t.id, label: t.tripNumber },
    related: [
      ...(t.truckId ? [{ type: "truck" as const, id: t.truckId, label: t.unitNumber ?? "" }] : []),
      ...(t.driverId ? [{ type: DRIVER_KIND, id: t.driverId, label: t.driverName ?? "" }] : []),
    ],
    facts: {
      ...(t.deliveredAt ? { deliveredAt: t.deliveredAt.toISOString() } : {}),
      missingMiles: [
        ...(t.loaded === null && !held.has(t.id) ? (["loaded"] as const) : []),
        ...(t.deadhead === null ? (["deadhead"] as const) : []),
      ],
    },
    reads: ["trip"],
    // The miles of a closed trip are changed as its pay is.
    fixes: [t.completedAt ? "trips.correctPay" : "trips.update"],
  }));
}

// ---- fuel tax ----

async function fuelTaxItems({ db, today, zone }: Ctx): Promise<Candidate[]> {
  const out: Candidate[] = [];
  for (const r of await unfiledReturns(db, today)) {
    out.push({
      kind: "ifta_return_due",
      key: `ifta_return_due:${r.quarter}`,
      urgency: r.daysLeft < 0 ? "now" : r.daysLeft <= 3 ? "today" : "soon",
      dueAt: dayOver(r.dueOn, zone),
      subject: { type: "ifta_return", id: r.quarter, label: r.quarter },
      related: [],
      facts: { quarter: r.quarter, dueOn: r.dueOn, daysLeft: r.daysLeft },
      reads: ["ifta"],
      fixes: ["ifta.returns.file"],
    });
  }
  return out;
}

// ---- expenses to review ----

// The longest waiting first; past this many the count stops.
const MOST_EXPENSES = 1000;

async function expenseItems({ db }: Ctx): Promise<Candidate[]> {
  const since = sql`coalesce(${expense.resubmittedAt}, ${expense.createdAt})`.mapWith(expense.createdAt);
  const rows = await db
    .select({
      id: expense.id,
      category: expense.category,
      vendor: expense.vendor,
      amount: expense.amount,
      incurredOn: expense.incurredOn,
      since,
      driverId: expense.driverId,
      driverName: driver.name,
      truckId: expense.truckId,
      truckNumber: truck.unitNumber,
      trailerId: expense.trailerId,
      trailerNumber: trailer.unitNumber,
    })
    .from(expense)
    .leftJoin(driver, eq(driver.id, expense.driverId))
    .leftJoin(truck, eq(truck.id, expense.truckId))
    .leftJoin(trailer, eq(trailer.id, expense.trailerId))
    .where(eq(expense.status, "submitted"))
    .orderBy(since, expense.id)
    .limit(MOST_EXPENSES);
  return rows.map((e) => ({
    kind: "expense_to_review",
    key: `expense_to_review:${e.id}`,
    urgency: "today",
    dueAt: e.since,
    subject: { type: "expense", id: e.id, label: e.vendor ?? e.category },
    related: [
      ...(e.driverId ? [{ type: DRIVER_KIND, id: e.driverId, label: e.driverName ?? "" }] : []),
      ...(e.truckId ? [{ type: "truck" as const, id: e.truckId, label: e.truckNumber ?? "" }] : []),
      ...(e.trailerId ? [{ type: "trailer" as const, id: e.trailerId, label: e.trailerNumber ?? "" }] : []),
    ],
    facts: { category: e.category, vendor: e.vendor, cost: Number(e.amount), incurredOn: e.incurredOn },
    reads: ["expense"],
    fixes: ["expenses.review"],
  }));
}

// Everything that needs attention in the sections asked for, in no order.
export async function needsAttention(
  db: Db,
  sections: readonly AttentionSection[],
  options: { now?: Date; planHours?: boolean; trips?: Reach; off?: FeaturesOff } = {},
): Promise<Candidate[]> {
  const want = new Set(sections);
  if (!want.size) return [];
  const now = options.now ?? new Date();
  const off = options.off ?? (await featuresOff(db));
  const zone = await fleetZone(db);
  const today = formatInZone(now, zone).slice(0, 10);
  const ctx: Ctx = {
    db,
    now,
    zone,
    today,
    dayEnds: dayOver(today, zone).getTime(),
    tunables: await tenantTunables(db),
    planHours: (options.planHours ?? true) && !off.has("hours_of_service"),
    trips: options.trips ?? { kind: "all" },
    off,
  };
  const out: Candidate[] = [];
  if (want.has("trips"))
    out.push(...(await tripItems(ctx)), ...(await unconfirmedItems(ctx)), ...(await milesItems(ctx)));
  if (want.has("loads") || want.has("billing")) out.push(...(await loadItems(ctx, want)));
  if (want.has("billing"))
    out.push(...(await invoiceItems(ctx)), ...(await unsentInvoices(ctx)), ...(await statementItems(ctx)));
  if (want.has("maintenance") && !off.has("maintenance")) out.push(...(await maintenanceItems(ctx)));
  if (want.has("compliance")) out.push(...(await complianceSection(ctx)));
  if (want.has("expenses") && !off.has("expenses")) out.push(...(await expenseItems(ctx)));
  if (want.has("fuel_tax") && !off.has("ifta")) out.push(...(await fuelTaxItems(ctx)));
  if (want.has("driver_pay") && !off.has("driver_pay"))
    out.push(...(await statementsToSettle(ctx)), ...(await bonusItems(ctx)));
  if (want.has("accounting") && !off.has("accounting"))
    out.push(...(await billItems(ctx)), ...(await bankItems(ctx)));
  if (want.has("equipment")) out.push(...(await trailerItems(ctx)));
  if (want.has("facilities") && !off.has("driver_tips")) out.push(...(await tipItems(ctx)));
  if (!off.size) return out;
  // Nothing of a feature that is off, nor a way to put things right in one.
  return out.flatMap((c) => {
    const fixes = c.fixes.filter((f) => {
      const feature = FIX_FEATURES[f];
      return feature === undefined || !off.has(feature);
    });
    return kindOn(c.kind, off) && fixes.length ? [{ ...c, fixes }] : [];
  });
}
