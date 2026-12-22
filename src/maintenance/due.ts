import { and, desc, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../db/client.js";
import {
  expense,
  getTenantSetting,
  type MaintenanceUnitKind,
  maintenanceAssignment,
  maintenanceProgram,
  maintenanceRecord,
  maintenanceService,
  type ServiceIntervals,
  setTenantSetting,
  terminal,
  trailer,
  truck,
} from "../db/schema/index.js";
import { fleetToday, fleetZone } from "../fleet/common.js";
import { localDay } from "../ifta/distance.js";
import { raiseFromJob } from "../notifications/raise.js";
import { type Tunables, tenantTunables } from "../tenancy/settings.js";

// What preventive maintenance is due (decision MA5), worked out when asked
// and never stored. For each unit in an active program and each of the
// program's services: when it was last done (the latest completed record
// naming the service, else the unit's start in the program), when it falls
// due by days, miles and engine hours (the unit's override first), and how
// far off that is from today and the unit's current readings.

export const DUE_STATES = ["ok", "due_soon", "overdue"] as const;
export type DueState = (typeof DUE_STATES)[number];

export type DueItem = {
  unitKind: MaintenanceUnitKind;
  unitId: string;
  unitNumber: string;
  programId: string;
  programName: string;
  serviceId: string;
  serviceName: string;
  category: string;
  intervals: { everyMiles: number | null; everyEngineHours: number | null; everyDays: number | null };
  lastDone: {
    on: string;
    odometer: number | null;
    engineHours: number | null;
    // The record that did it; null: counted from the unit's start in the program.
    maintenanceId: string | null;
  };
  // The unit's readings that what is left is counted from.
  current: Readings;
  dueOn: string | null;
  dueAtMiles: number | null;
  dueAtEngineHours: number | null;
  daysLeft: number | null;
  milesLeft: number | null;
  engineHoursLeft: number | null;
  // Due by miles or engine hours with no reading to count from yet.
  needsReading: boolean;
  state: DueState;
  // An open or in-progress record already booked for this service.
  openMaintenanceId: string | null;
};

// The day each was read is the fleet's day; null exactly when the reading is.
export type Readings = {
  odometer: number | null;
  odometerReadOn: string | null;
  engineHours: number | null;
  engineHoursReadOn: string | null;
};

const DAY_MS = 86_400_000;
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const num = (v: string | number | null | undefined) => (v === null || v === undefined ? null : Number(v));

const unread = (): Readings => ({
  odometer: null,
  odometerReadOn: null,
  engineHours: null,
  engineHoursReadOn: null,
});

// Takes a reading when it is higher than the one held, or the same and later:
// a truck that has not moved was still read today.
function take(
  cur: Readings,
  value: "odometer" | "engineHours",
  reading: string | number | null,
  on: string | null,
) {
  const v = num(reading);
  if (v === null || !Number.isFinite(v) || on === null) return;
  const readOn = value === "odometer" ? "odometerReadOn" : "engineHoursReadOn";
  const held = cur[value];
  const heldOn = cur[readOn];
  if (held === null || v > held || (v === held && (heldOn === null || on > heldOn))) {
    cur[value] = v;
    cur[readOn] = on;
  }
}

// Each unit's current readings: the highest odometer any source reported
// (a position from telematics, a maintenance record, an expense) and the
// highest engine hours on a record, each with the day it was read. Odometers
// only go up, so the highest is the latest that is not a typing error.
export async function currentReadings(
  db: Pick<Tx, "select">,
  kind: MaintenanceUnitKind,
  ids: string[],
): Promise<Map<string, Readings>> {
  const out = new Map<string, Readings>();
  if (!ids.length) return out;
  for (const id of ids) out.set(id, unread());
  const zone = await fleetZone(db);
  const unitCol = kind === "truck" ? maintenanceRecord.truckId : maintenanceRecord.trailerId;
  // The day a record's reading was taken. A row from before those days were
  // kept (migration 0078) has none: the day it was completed, else the moment it
  // was started or entered, whichever is earlier, made the fleet's day here.
  // Days are worked out in Node, never by the database: it refuses or misreads
  // some of the zone names a terminal may have (US/Central, -05:00).
  const entered = sql`least(${maintenanceRecord.startedAt}, ${maintenanceRecord.createdAt})`;
  // The highest value and, of the rows that have it, the latest day.
  const highest = (col: AnyPgColumn, day: SQL, moment: SQL) => {
    const first = (what: SQL) => sql<string | null>`((array_agg(${what}
      order by ${col} desc, coalesce(${day}, ${moment}::date) desc, ${day} desc nulls last, ${moment} desc)
      filter (where ${col} is not null))[1])::text`;
    return {
      value: sql<string | null>`max(${col})`,
      day: first(day),
      moment: first(sql`extract(epoch from ${moment})`),
    };
  };
  const dayOf = (day: string | null, epoch: string | null) =>
    day ?? (epoch === null ? null : localDay(new Date(Number(epoch) * 1000), zone));
  const odometers = highest(
    maintenanceRecord.odometer,
    sql`coalesce(${maintenanceRecord.odometerReadOn}, ${maintenanceRecord.completedOn})`,
    entered,
  );
  const hours = highest(
    maintenanceRecord.engineHours,
    sql`coalesce(${maintenanceRecord.engineHoursReadOn}, ${maintenanceRecord.completedOn})`,
    entered,
  );
  const records = await db
    .select({
      id: unitCol,
      odometer: odometers.value,
      odometerDay: odometers.day,
      odometerMoment: odometers.moment,
      hours: hours.value,
      hoursDay: hours.day,
      hoursMoment: hours.moment,
    })
    .from(maintenanceRecord)
    .where(inArray(unitCol, ids))
    .groupBy(unitCol);
  for (const r of records) {
    const cur = out.get(r.id as string);
    if (cur) {
      take(cur, "odometer", r.odometer, dayOf(r.odometerDay, r.odometerMoment));
      take(cur, "engineHours", r.hours, dayOf(r.hoursDay, r.hoursMoment));
    }
  }
  const expenseCol = kind === "truck" ? expense.truckId : expense.trailerId;
  const spent = await db
    .select({
      id: expenseCol,
      odometer: sql<string | null>`max(${expense.odometer})`,
      on: sql<string | null>`((array_agg(${expense.incurredOn}
        order by ${expense.odometer} desc, ${expense.incurredOn} desc))[1])::text`,
    })
    .from(expense)
    .where(and(inArray(expenseCol, ids), isNotNull(expense.odometer)))
    .groupBy(expenseCol);
  for (const r of spent) {
    const cur = out.get(r.id as string);
    if (cur) take(cur, "odometer", r.odometer, r.on);
  }
  if (kind === "truck") {
    // The latest reading each truck's positions carry.
    const latest = (what: SQL) => sql<string | null>`(select ${what} from position p
      where p.truck_id = ${truck}.id and p.odometer_miles is not null
      order by p.recorded_at desc limit 1)`;
    const read = await db
      .select({
        id: truck.id,
        odometer: latest(sql`floor(p.odometer_miles)`),
        on: latest(sql`extract(epoch from p.recorded_at)`),
      })
      .from(truck)
      .where(inArray(truck.id, ids));
    for (const r of read) {
      const cur = out.get(r.id);
      if (cur) take(cur, "odometer", r.odometer, dayOf(null, r.on));
    }
  }
  return out;
}

export type DueQuery = {
  unitKind?: MaintenanceUnitKind | undefined;
  unitId?: string | undefined;
  programId?: string | undefined;
};

type Assignment = {
  programId: string;
  programName: string;
  appliesTo: MaintenanceUnitKind;
  unitId: string;
  unitNumber: string;
  startedOn: string;
  startOdometer: number | null;
  startEngineHours: number | null;
  overrides: Record<string, ServiceIntervals>;
};

async function assignments(db: Pick<Tx, "select">, q: DueQuery): Promise<Assignment[]> {
  const rows = await db
    .select({
      programId: maintenanceProgram.id,
      programName: maintenanceProgram.name,
      appliesTo: maintenanceProgram.appliesTo,
      truckId: maintenanceAssignment.truckId,
      trailerId: maintenanceAssignment.trailerId,
      truckNumber: truck.unitNumber,
      trailerNumber: trailer.unitNumber,
      startedOn: maintenanceAssignment.startedOn,
      startOdometer: maintenanceAssignment.startOdometer,
      startEngineHours: maintenanceAssignment.startEngineHours,
      overrides: maintenanceAssignment.overrides,
    })
    .from(maintenanceAssignment)
    .innerJoin(maintenanceProgram, eq(maintenanceProgram.id, maintenanceAssignment.programId))
    .leftJoin(truck, eq(truck.id, maintenanceAssignment.truckId))
    .leftJoin(trailer, eq(trailer.id, maintenanceAssignment.trailerId))
    .where(
      and(
        isNull(maintenanceProgram.archivedAt),
        // An archived unit is out of the fleet: nothing is due on it.
        sql`coalesce(${truck.archivedAt}, ${trailer.archivedAt}) is null`,
        q.programId ? eq(maintenanceProgram.id, q.programId) : undefined,
        q.unitKind ? eq(maintenanceProgram.appliesTo, q.unitKind) : undefined,
        q.unitId
          ? sql`coalesce(${maintenanceAssignment.truckId}, ${maintenanceAssignment.trailerId}) = ${q.unitId}`
          : undefined,
      ),
    );
  return rows.map((r) => ({
    programId: r.programId,
    programName: r.programName,
    appliesTo: r.appliesTo,
    unitId: (r.truckId ?? r.trailerId) as string,
    unitNumber: (r.truckNumber ?? r.trailerNumber) as string,
    startedOn: r.startedOn,
    startOdometer: r.startOdometer,
    startEngineHours: num(r.startEngineHours),
    overrides: r.overrides,
  }));
}

// Everything due, for the units asked about, judged against today (YYYY-MM-DD).
export async function dueItems(
  db: Pick<Tx, "select">,
  q: DueQuery,
  today: string,
  tunables: Pick<
    Tunables,
    "maintenanceDueSoonDays" | "maintenanceDueSoonMiles" | "maintenanceDueSoonEngineHours"
  >,
): Promise<DueItem[]> {
  const units = await assignments(db, q);
  if (!units.length) return [];
  const programIds = [...new Set(units.map((u) => u.programId))];
  const services = await db
    .select()
    .from(maintenanceService)
    .where(inArray(maintenanceService.programId, programIds))
    .orderBy(maintenanceService.position);
  const serviceIds = services.map((s) => s.id);
  // Every completed record naming a service, newest first; and the open ones.
  const done = serviceIds.length
    ? await db
        .select({
          id: maintenanceRecord.id,
          serviceId: maintenanceRecord.serviceId,
          unitId: sql<string>`coalesce(${maintenanceRecord.truckId}, ${maintenanceRecord.trailerId})`,
          status: maintenanceRecord.status,
          completedOn: maintenanceRecord.completedOn,
          odometer: maintenanceRecord.odometer,
          engineHours: maintenanceRecord.engineHours,
        })
        .from(maintenanceRecord)
        .where(
          and(
            inArray(maintenanceRecord.serviceId, serviceIds),
            inArray(maintenanceRecord.status, ["completed", "open", "in_progress"]),
          ),
        )
        .orderBy(desc(maintenanceRecord.completedOn), desc(maintenanceRecord.id))
    : [];
  const readings = new Map<string, Readings>();
  for (const kind of ["truck", "trailer"] as const) {
    const ids = units.filter((u) => u.appliesTo === kind).map((u) => u.unitId);
    for (const [k, v] of await currentReadings(db, kind, [...new Set(ids)])) readings.set(k, v);
  }
  const out: DueItem[] = [];
  for (const u of units) {
    const now = readings.get(u.unitId) ?? unread();
    for (const s of services.filter((x) => x.programId === u.programId)) {
      const o = u.overrides[s.id] ?? {};
      const intervals = {
        everyMiles: o.everyMiles === undefined ? s.everyMiles : o.everyMiles,
        everyEngineHours: o.everyEngineHours === undefined ? s.everyEngineHours : o.everyEngineHours,
        everyDays: o.everyDays === undefined ? s.everyDays : o.everyDays,
      };
      const mine = done.filter((d) => d.serviceId === s.id && d.unitId === u.unitId);
      const last = mine.find((d) => d.status === "completed");
      const open = mine.find((d) => d.status !== "completed");
      const lastDone = last
        ? {
            on: last.completedOn as string,
            odometer: last.odometer,
            engineHours: num(last.engineHours),
            maintenanceId: last.id,
          }
        : {
            on: u.startedOn,
            odometer: u.startOdometer,
            engineHours: u.startEngineHours,
            maintenanceId: null,
          };
      const dueOn = intervals.everyDays ? addDays(lastDone.on, intervals.everyDays) : null;
      const dueAtMiles =
        intervals.everyMiles && lastDone.odometer !== null ? lastDone.odometer + intervals.everyMiles : null;
      const dueAtEngineHours =
        intervals.everyEngineHours && lastDone.engineHours !== null
          ? lastDone.engineHours + intervals.everyEngineHours
          : null;
      const daysLeft = dueOn ? daysBetween(today, dueOn) : null;
      const milesLeft = dueAtMiles !== null && now.odometer !== null ? dueAtMiles - now.odometer : null;
      const engineHoursLeft =
        dueAtEngineHours !== null && now.engineHours !== null
          ? Math.round((dueAtEngineHours - now.engineHours) * 10) / 10
          : null;
      const needsReading =
        (intervals.everyMiles !== null && milesLeft === null) ||
        (intervals.everyEngineHours !== null && engineHoursLeft === null);
      const over =
        (daysLeft !== null && daysLeft < 0) ||
        (milesLeft !== null && milesLeft < 0) ||
        (engineHoursLeft !== null && engineHoursLeft < 0);
      const soon =
        (daysLeft !== null && daysLeft <= tunables.maintenanceDueSoonDays) ||
        (milesLeft !== null && milesLeft <= tunables.maintenanceDueSoonMiles) ||
        (engineHoursLeft !== null && engineHoursLeft <= tunables.maintenanceDueSoonEngineHours);
      out.push({
        unitKind: u.appliesTo,
        unitId: u.unitId,
        unitNumber: u.unitNumber,
        programId: u.programId,
        programName: u.programName,
        serviceId: s.id,
        serviceName: s.name,
        category: s.category,
        intervals,
        lastDone,
        current: now,
        dueOn,
        dueAtMiles,
        dueAtEngineHours,
        daysLeft,
        milesLeft,
        engineHoursLeft,
        needsReading,
        state: over ? "overdue" : soon ? "due_soon" : "ok",
        openMaintenanceId: open?.id ?? null,
      });
    }
  }
  return out;
}

// The overdue services on a truck and its trailers, as dispatch warnings
// (a warning, never a block: out of service is the only block).
export async function overdueWarnings(
  tx: Pick<Tx, "select">,
  truckId: string | null,
  trailerIds: string[],
  now = new Date(),
): Promise<string[]> {
  const units = [...(truckId ? [truckId] : []), ...trailerIds];
  if (!units.length) return [];
  const today = await fleetToday(tx, now);
  const tunables = await tenantTunables(tx);
  const out: string[] = [];
  for (const unitId of units) {
    const items = await dueItems(tx, { unitId }, today, tunables);
    for (const i of items.filter((x) => x.state === "overdue")) {
      const label = i.unitKind === "truck" ? "Truck" : "Trailer";
      out.push(`${label} ${i.unitNumber}: ${i.serviceName} is overdue`);
    }
  }
  return out;
}

// ---- the daily notice (maintenance.due) ----

const SCAN_KEY = "maintenance_scan";

// Raises maintenance.due once for each service that has become due soon or
// overdue since it was last done, once a local day (the default terminal's
// zone), from the compliance scan's hour on. The dedupe key names the
// record or start it counts from and the state, so each is raised once.
export async function scanMaintenanceDue(db: Db, now = new Date(), fromHour = 6): Promise<number> {
  const [home] = await db
    .select({ tz: terminal.timezone })
    .from(terminal)
    .where(eq(terminal.isDefault, true));
  const zone = home?.tz ?? "UTC";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const today = `${get("year")}-${get("month")}-${get("day")}`;
  if (Number(get("hour")) < fromHour) return 0;
  if ((await getTenantSetting<string>(db, SCAN_KEY)) === today) return 0;
  const tunables = await tenantTunables(db);
  const items = await dueItems(db, {}, today, tunables);
  let raised = 0;
  for (const i of items) {
    if (i.state === "ok") continue;
    const basis = i.lastDone.maintenanceId ?? `start:${i.lastDone.on}`;
    await raiseFromJob(db, {
      type: "maintenance.due",
      entity: { kind: i.unitKind, id: i.unitId },
      data: {
        unitKind: i.unitKind,
        unitId: i.unitId,
        subject: `${i.unitKind === "truck" ? "Truck" : "Trailer"} ${i.unitNumber}`,
        programName: i.programName,
        serviceId: i.serviceId,
        serviceName: i.serviceName,
        state: i.state,
        dueOn: i.dueOn,
        dueAtMiles: i.dueAtMiles,
        dueAtEngineHours: i.dueAtEngineHours,
      },
      target: { kind: "holders" },
      key: `maintenance.due:${i.unitId}:${i.serviceId}:${basis}:${i.state}`,
    });
    raised++;
  }
  await setTenantSetting(db, SCAN_KEY, today);
  return raised;
}
