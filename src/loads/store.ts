import { and, asc, eq, exists, inArray, isNotNull, isNull, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import { customerFor } from "../customers/store.js";
import type { Tx } from "../db/client.js";
import {
  type AppointmentKind,
  type CancelReason,
  carrierStatementLine,
  customer,
  facility,
  invoice,
  invoiceLine,
  invoiceLoad,
  type LoadKind,
  type LoadStatus,
  load,
  loadBookedRateItem,
  loadNumberCounter,
  loadRateItem,
  loadStop,
  type RateItemType,
  SERVICE_TYPES_FOR,
  type ServiceType,
  type StopType,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import type { Site } from "../facilities/hours.js";
import { fleetToday } from "../fleet/common.js";
import { dayEnd, dayStart } from "../fleet/days.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import type { TimeWindow } from "../http/listFilters.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import {
  facilityUnavailable,
  loadCancelled,
  loadHasStops,
  loadInvoiced,
  loadKindFixed,
  loadNumberTaken,
  loadOnTrip,
  Problem,
} from "../http/problems.js";
import { byAmount, byInstant, naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { type Fills, refill } from "../routing/legs.js";
import { loadFieldOf, loadRoutesOf, loadStillAsked } from "../routing/store.js";
import { seedFromCustomer } from "../tracking/store.js";
import {
  carriedBy,
  coverageOf,
  deliveredAtOf,
  loadOnLiveTrip,
  type StopCoverage,
} from "../trips/coverage.js";
import { askPlans } from "../trips/planJob.js";
import { inWindow, loadMatches } from "./search.js";
import { parseAppointment, wallClockIn } from "./time.js";

// Every write to a load, its stops and its revenue lines. Each runs in its
// caller's transaction, locks the load row first (or creates it), and writes
// its one event, which the journal writes at commit. A partial update changes exactly the fields it names:
// nothing is recomputed or cleared as a side effect (issue #20), and a stop
// keeps its id through every edit.

export const LOAD_KIND = "load" as const;

export type LoadRow = typeof load.$inferSelect;
export type StopRow = typeof loadStop.$inferSelect & {
  facilityName: string;
  facilityCity: string;
  facilityState: string;
  site: Site;
  // The trip stop that works it, on a trip not cancelled; null when none.
  trip: StopCoverage | null;
};
export type RateItemRow = typeof loadRateItem.$inferSelect;
// A revenue line and the live invoice that bills it, if one does (RC3).
export type BilledRateItemRow = RateItemRow & {
  billedOn: { invoiceId: string; invoiceNumber: string } | null;
};
// The invoice a load is billed on now, as the load shows it.
export type LoadInvoiceRow = {
  id: string;
  invoiceNumber: string;
  invoicedOn: string;
  dueOn: string;
  status: string;
};
export type LoadRecord = LoadRow & {
  customerName: string;
  // The customer's own (src/trips/lateness.ts).
  customerGrace: number | null;
  invoice: LoadInvoiceRow | null;
  stops: StopRow[];
  rateItems: BilledRateItemRow[];
  bookedRateItems: RateItemRow[];
  // The last delivery's departure, once every delivery stop is departed on a trip.
  deliveredAt: Date | null;
};

export type StopFields = {
  type: StopType;
  serviceType?: ServiceType | null | undefined;
  facilityId: string;
  timezone?: string | undefined;
  appointmentKind?: AppointmentKind | undefined;
  appointmentStart?: string | undefined;
  appointmentEnd?: string | null | undefined;
  reference?: string | null | undefined;
  label?: string | null | undefined;
  notes?: string | null | undefined;
  arrivalGraceMinutes?: number | null | undefined;
};
// Some of a stop's fields: for an existing stop, only those given change.
export type StopEdit = { [K in keyof StopFields]?: StopFields[K] | undefined };
// An entry of a load's stop list: with an id, an edit of that stop; without,
// a new stop, which needs type and facilityId, and appointmentStart unless it
// is to be scheduled.
export type StopInput = StopEdit & { id?: string | undefined };

// An entry of a load's revenue lines: with an id, an edit of that line (only
// the fields it names); without, a new line, which needs type and amount.
export type RateItemInput = {
  id?: string | undefined;
  type?: RateItemType | undefined;
  description?: string | null | undefined;
  amount?: number | undefined;
};

export type LoadInput = {
  loadNumber?: string | undefined;
  customerId: string;
  kind?: LoadKind | undefined;
  customerRef?: string | null | undefined;
  commodity?: string | null | undefined;
  weightLbs?: number | null | undefined;
  pieceCount?: number | null | undefined;
  equipmentType?: string | null | undefined;
  miles?: number | null | undefined;
  cargoValue?: number | null | undefined;
  hazmat?: boolean | undefined;
  specialInstructions?: string | null | undefined;
  notes?: string | null | undefined;
  arrivalGraceMinutes?: number | null | undefined;
  tags?: string[] | undefined;
  stops?: StopFields[] | undefined;
  rateItems?: RateItemInput[] | undefined;
};

export type LoadPatch = {
  loadNumber?: string | undefined;
  customerId?: string | undefined;
  kind?: LoadKind | undefined;
  customerRef?: string | null | undefined;
  commodity?: string | null | undefined;
  weightLbs?: number | null | undefined;
  pieceCount?: number | null | undefined;
  equipmentType?: string | null | undefined;
  miles?: number | null | undefined;
  cargoValue?: number | null | undefined;
  hazmat?: boolean | undefined;
  specialInstructions?: string | null | undefined;
  notes?: string | null | undefined;
  arrivalGraceMinutes?: number | null | undefined;
  tags?: string[] | undefined;
  stops?: StopInput[] | undefined;
  rateItems?: RateItemInput[] | undefined;
};

// Fields of an invoiced load that can still change: what bills nothing.
const OPEN_AFTER_INVOICE = new Set(["notes", "tags", "arrivalGraceMinutes"]);

const PLAIN = [
  "loadNumber",
  "customerRef",
  "commodity",
  "weightLbs",
  "pieceCount",
  "equipmentType",
  "hazmat",
  "specialInstructions",
  "notes",
  "arrivalGraceMinutes",
] as const;

const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

// Who writes: a caller, or the system (miles filled in).
type Actor = SignedIn | { kind: "system" };

export const loadEvent = (
  tx: Tx,
  actor: Actor,
  type: "created" | "updated" | "deleted",
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${LOAD_KIND}.${type}`, entityKind: LOAD_KIND, entityId: id, actor, payload });

// What of a load the crews of its trips are told (src/trips/planChanges.ts).
const TOLD_TO_CREWS = ["stops", "specialInstructions", "hazmat"];

// The load as it is now, read again after a write, and its update event with
// old and new values (src/events/changes.ts). was is the load as read just
// after its row lock, before the write.
export async function loadUpdated(
  tx: Tx,
  actor: Actor,
  was: LoadRecord,
  changed: string[],
  extra: Record<string, unknown> = {},
): Promise<LoadRecord> {
  const now = await findLoad(tx, was.id);
  if (!now) throw new Error("load update: the load is gone");
  loadEvent(tx, actor, "updated", was.id, { ...changePayload(LOAD_KIND, was, now, changed), ...extra });
  if (changed.some((c) => TOLD_TO_CREWS.includes(c))) await askPlans(tx, { loadId: was.id });
  return now;
}

// The whole load, read under the row lock lockLoad took (here or in the
// invoice store, which writes load events too).
export async function lockedRecord(tx: Tx, id: string): Promise<LoadRecord> {
  const record = await findLoad(tx, id);
  if (!record) throw new Error("load update: the locked load is gone");
  return record;
}

async function guardNumber<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "load_customer_number_live") {
      throw loadNumberTaken("Another load of this customer that is not cancelled has this number");
    }
    throw err;
  }
}

// A number for a load created without one: LD-<year>-<n>, n counting up from
// 1 each year (the year where the fleet is), skipping any a load already carries.
async function nextLoadNumber(tx: Tx, now: Date): Promise<string> {
  const year = Number((await fleetToday(tx, now)).slice(0, 4));
  for (;;) {
    const [row] = await tx
      .insert(loadNumberCounter)
      .values({ year, last: 1 })
      .onConflictDoUpdate({
        target: [loadNumberCounter.tenantId, loadNumberCounter.year],
        set: { last: sql`${loadNumberCounter.last} + 1` },
      })
      .returning({ last: loadNumberCounter.last });
    if (!row) throw new Error("nextLoadNumber: no counter row");
    const candidate = `LD-${year}-${String(row.last).padStart(4, "0")}`;
    const [taken] = await tx
      .select({ id: load.id })
      .from(load)
      .where(eq(sql`lower(${load.loadNumber})`, candidate.toLowerCase()))
      .limit(1);
    if (!taken) return candidate;
  }
}

// Money in the database is numeric(12, 2): carried as cents to compare and add.
export const cents = (amount: number | string) => Math.round(Number(amount) * 100);
const amountColumn = (amount: number) => (cents(amount) / 100).toFixed(2);

const milesColumn = (miles: number | null) => (miles === null ? null : miles.toFixed(1));
const moneyColumn = (amount: number | null) => (amount === null ? null : amount.toFixed(2));
const sameMiles = (a: string | null, b: string | null) =>
  (a === null ? null : Number(a)) === (b === null ? null : Number(b));

// ---- stops ----

type FacilityInfo = { id: string; timezone: string | null; archived: boolean };

async function facilityOf(tx: Tx, id: string, cache: Map<string, FacilityInfo>): Promise<FacilityInfo> {
  const known = cache.get(id);
  if (known) return known;
  const [row] = await tx
    .select({ id: facility.id, timezone: facility.timezone, archivedAt: facility.archivedAt })
    .from(facility)
    .where(eq(facility.id, id))
    .for("share");
  if (!row) throw facilityUnavailable("No facility has this id");
  const info = { id: row.id, timezone: row.timezone, archived: row.archivedAt !== null };
  cache.set(id, info);
  return info;
}

type StopValues = {
  type: StopType;
  serviceType: ServiceType | null;
  facilityId: string;
  timezone: string;
  appointmentKind: AppointmentKind;
  appointmentStart: Date | null;
  appointmentEnd: Date | null;
  reference: string | null;
  label: string | null;
  notes: string | null;
  arrivalGraceMinutes: number | null;
};

const STOP_FIELDS = [
  "type",
  "serviceType",
  "facilityId",
  "timezone",
  "appointmentKind",
  "appointmentStart",
  "appointmentEnd",
  "reference",
  "label",
  "notes",
  "arrivalGraceMinutes",
] as const;

// What a stop a trip has reached keeps (writeStops).
const REACHED_FIXED = [
  "type",
  "facilityId",
  "timezone",
  "appointmentKind",
  "appointmentStart",
  "appointmentEnd",
] as const;

const sameValue = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;

function appointment(given: string, timezone: string, field: string, index: number): Date {
  const parsed = parseAppointment(given, timezone);
  if (!parsed.ok) throw badInput(`stops[${index}].${field}: ${parsed.reason}`);
  return parsed.at;
}

// A stop's values after an edit (before is null for a new stop). A facility
// newly named must be active. The time zone is the one given, else the
// facility's when the facility is new to the stop, else the stop's own.
// Appointment times given without an offset are read in that zone; a time
// not given keeps its instant.
async function stopValues(
  tx: Tx,
  before: StopValues | null,
  edit: StopEdit,
  index: number,
  facilities: Map<string, FacilityInfo>,
): Promise<StopValues> {
  const facilityId = edit.facilityId ?? before?.facilityId;
  const type = edit.type ?? before?.type;
  if (!facilityId || !type) {
    throw badInput(`stops[${index}]: a new stop needs type and facilityId`);
  }
  // The kind given; else a booked appointment when a time is given (or the
  // stop had one), else to be scheduled.
  const appointmentKind: AppointmentKind =
    edit.appointmentKind ??
    (edit.appointmentStart !== undefined
      ? before?.appointmentKind === "fcfs"
        ? "fcfs"
        : "appointment"
      : (before?.appointmentKind ?? "to_schedule"));
  const place = await facilityOf(tx, facilityId, facilities);
  const newPlace = facilityId !== before?.facilityId;
  if (newPlace && place.archived) {
    throw facilityUnavailable(`stops[${index}]: the facility is archived; restore it first`);
  }
  const timezone = edit.timezone ?? (newPlace ? (place.timezone ?? before?.timezone) : before?.timezone);
  if (!timezone) {
    throw facilityUnavailable(`stops[${index}]: the facility has no time zone yet; give the stop's timezone`);
  }
  const serviceType = edit.serviceType !== undefined ? edit.serviceType : (before?.serviceType ?? null);
  if (serviceType !== null && !SERVICE_TYPES_FOR[type].includes(serviceType)) {
    throw badInput(`stops[${index}].serviceType: ${serviceType} is not a ${type} service`);
  }
  // A time not given keeps its local clock time: a stop moved to a facility in
  // another zone keeps its 08:00 appointment, now 08:00 there.
  const kept = (at: Date, field: string) =>
    before && timezone !== before.timezone
      ? appointment(wallClockIn(at, before.timezone), timezone, field, index)
      : at;
  let appointmentStart: Date | null = null;
  let appointmentEnd: Date | null = null;
  if (appointmentKind === "to_schedule") {
    if ((edit.appointmentStart ?? null) !== null || (edit.appointmentEnd ?? null) !== null) {
      throw badInput(`stops[${index}]: a stop to be scheduled has no appointment times`);
    }
  } else {
    appointmentStart =
      edit.appointmentStart !== undefined
        ? appointment(edit.appointmentStart, timezone, "appointmentStart", index)
        : before?.appointmentStart
          ? kept(before.appointmentStart, "appointmentStart")
          : null;
    appointmentEnd =
      edit.appointmentEnd === undefined
        ? before?.appointmentEnd
          ? kept(before.appointmentEnd, "appointmentEnd")
          : null
        : edit.appointmentEnd === null
          ? null
          : appointment(edit.appointmentEnd, timezone, "appointmentEnd", index);
    if (appointmentStart === null) {
      throw badInput(`stops[${index}].appointmentStart: needed unless the stop is to be scheduled`);
    }
    if (appointmentKind === "fcfs" && appointmentEnd === null) {
      throw badInput(
        `stops[${index}].appointmentEnd: a first come, first served stop needs its window's end`,
      );
    }
    if (appointmentEnd !== null && appointmentEnd < appointmentStart) {
      throw badInput(`stops[${index}].appointmentEnd: must not be before appointmentStart`);
    }
  }
  return {
    type,
    serviceType,
    facilityId,
    timezone,
    appointmentKind,
    appointmentStart,
    appointmentEnd,
    reference: edit.reference !== undefined ? edit.reference : (before?.reference ?? null),
    label: edit.label !== undefined ? edit.label : (before?.label ?? null),
    notes: edit.notes !== undefined ? edit.notes : (before?.notes ?? null),
    arrivalGraceMinutes:
      edit.arrivalGraceMinutes !== undefined
        ? edit.arrivalGraceMinutes
        : (before?.arrivalGraceMinutes ?? null),
  };
}

// Make the load's stops exactly the list given, in its order. An entry with an
// id edits that stop (only the fields it names); one without is a new stop; a
// stop left out is removed. True when anything changed.
async function writeStops(
  tx: Tx,
  loadId: string,
  list: StopInput[],
  facilities: Map<string, FacilityInfo>,
): Promise<boolean> {
  const before = await tx
    .select()
    .from(loadStop)
    .where(eq(loadStop.loadId, loadId))
    .orderBy(asc(loadStop.position));
  const byId = new Map(before.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const planned: Array<{ id: string | null; values: StopValues }> = [];
  for (const [index, entry] of list.entries()) {
    const id = entry.id ?? null;
    if (id !== null) {
      if (!byId.has(id)) throw badInput(`stops[${index}].id: this load has no stop with this id`);
      if (seen.has(id)) throw badInput(`stops[${index}].id: the stop is listed twice`);
      seen.add(id);
    }
    const prior = id === null ? null : (byId.get(id) ?? null);
    const { id: _id, ...edit } = entry;
    planned.push({ id, values: await stopValues(tx, prior, edit, index, facilities) });
  }
  // Freight is picked up before it is delivered: the first stop is a pickup,
  // and no delivery is booked to start before the first pickup.
  if (planned.length) {
    const first = planned[0]?.values;
    if (first?.type !== "pickup") throw badInput("stops[0].type: a load's first stop is a pickup");
    const firstPickupAt = first.appointmentStart;
    for (const [index, p] of planned.entries()) {
      const at = p.values.appointmentStart;
      if (p.values.type === "delivery" && firstPickupAt && at && at < firstPickupAt) {
        throw badInput(
          `stops[${index}].appointmentStart: a delivery starts no earlier than the first pickup`,
        );
      }
    }
  }
  // A stop a trip has reached is history: its type, place and appointment
  // are what the trip's progress and the load's delivery were judged on, and
  // detention is counted from them.
  const reached = new Set(
    before.length
      ? (
          await tx
            .select({ id: tripStop.loadStopId })
            .from(tripStop)
            .innerJoin(trip, eq(trip.id, tripStop.tripId))
            .where(
              and(
                inArray(
                  tripStop.loadStopId,
                  before.map((s) => s.id),
                ),
                isNotNull(tripStop.actualArrival),
                isNull(trip.cancelledAt),
              ),
            )
        ).map((r) => r.id as string)
      : [],
  );
  for (const [index, p] of planned.entries()) {
    if (p.id === null || !reached.has(p.id)) continue;
    const prior = byId.get(p.id) as typeof loadStop.$inferSelect;
    const moved = REACHED_FIXED.find((f) => !sameValue(prior[f], p.values[f]));
    if (moved) {
      throw loadOnTrip(`stops[${index}].${moved}: a trip has reached this stop; it no longer changes`);
    }
  }
  let changed = false;
  const gone = before.filter((s) => !seen.has(s.id)).map((s) => s.id);
  if (gone.length) {
    try {
      await tx.delete(loadStop).where(inArray(loadStop.id, gone));
    } catch (err) {
      if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) {
        throw loadOnTrip("A trip has a stop on a load stop being removed; take it off the trip first");
      }
      throw err;
    }
    changed = true;
  }
  // Positions are unique per load: move the kept stops out of the way first.
  const kept = planned.filter((p) => p.id !== null);
  const moves = planned.some((p, i) => p.id !== null && byId.get(p.id)?.position !== i + 1);
  if (moves && kept.length) {
    await tx
      .update(loadStop)
      .set({ position: sql`${loadStop.position} + 10000` })
      .where(
        inArray(
          loadStop.id,
          kept.map((p) => p.id as string),
        ),
      );
  }
  for (const [i, p] of planned.entries()) {
    const position = i + 1;
    if (p.id === null) {
      await tx.insert(loadStop).values({ loadId, position, ...p.values });
      changed = true;
      continue;
    }
    const prior = byId.get(p.id) as typeof loadStop.$inferSelect;
    const diff: Partial<StopValues & { position: number }> = {};
    for (const field of STOP_FIELDS) {
      if (!sameValue(prior[field], p.values[field]))
        (diff as Record<string, unknown>)[field] = p.values[field];
    }
    if (moves) diff.position = position;
    if (Object.keys(diff).length) {
      await tx.update(loadStop).set(diff).where(eq(loadStop.id, p.id));
      if (Object.keys(diff).some((k) => k !== "position") || prior.position !== position) changed = true;
    }
  }
  return changed;
}

// ---- rate items ----

type RateValues = { type: RateItemType; description: string | null; amount: number | string };
// A line as it should be after a write: id null for a new line; an id not on
// the load now (only reinstateLoad plans those) is inserted with that id.
type PlannedLine = { id: string | null; values: RateValues };

const sameRate = (a: RateValues, b: RateValues) =>
  a.type === b.type && a.description === b.description && cents(a.amount) === cents(b.amount);

// Resolve a list of lines against the load's lines: an entry with an id edits
// that line (only the fields it names), one without is a new line, and a line
// left out is removed.
async function planRateItems(
  tx: Tx,
  loadId: string,
  list: RateItemInput[],
): Promise<{ before: RateItemRow[]; planned: PlannedLine[] }> {
  const before = await rateItemsOf(tx, loadId);
  const byId = new Map(before.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const planned: PlannedLine[] = [];
  for (const [index, entry] of list.entries()) {
    const id = entry.id ?? null;
    const prior = id === null ? undefined : byId.get(id);
    if (id !== null) {
      if (!prior) throw badInput(`rateItems[${index}].id: this load has no revenue line with this id`);
      if (seen.has(id)) throw badInput(`rateItems[${index}].id: the line is listed twice`);
      seen.add(id);
    }
    const type = entry.type ?? prior?.type;
    const amount = entry.amount ?? prior?.amount;
    if (type === undefined || amount === undefined) {
      throw badInput(`rateItems[${index}]: a new line needs type and amount`);
    }
    const description = entry.description !== undefined ? entry.description : (prior?.description ?? null);
    planned.push({ id, values: { type, description, amount } });
  }
  return { before, planned };
}

// True when writing the plan would leave the lines as they are. A line given
// without an id matches the line at its place when nothing else differs, so a
// client that sends the list back unchanged without ids changes nothing.
const unchanged = (before: RateItemRow[], planned: PlannedLine[]) =>
  before.length === planned.length &&
  planned.every((p, i) => {
    const prior = before[i] as RateItemRow;
    return (p.id === null || p.id === prior.id) && sameRate(prior, p.values);
  });

// Make the load's lines exactly the plan, in its order, keeping the id of
// every line that stays (AGENTS.md: rows with stable ids). True when anything
// changed.
async function applyRateItems(
  tx: Tx,
  loadId: string,
  before: RateItemRow[],
  planned: PlannedLine[],
): Promise<boolean> {
  if (unchanged(before, planned)) return false;
  const byId = new Map(before.map((r) => [r.id, r]));
  const kept = new Set(planned.flatMap((p) => (p.id !== null && byId.has(p.id) ? [p.id] : [])));
  const gone = before.filter((r) => !kept.has(r.id)).map((r) => r.id);
  if (gone.length) await tx.delete(loadRateItem).where(inArray(loadRateItem.id, gone));
  // Positions are unique per load: move the kept lines out of the way first.
  if (kept.size) {
    await tx
      .update(loadRateItem)
      .set({ position: sql`${loadRateItem.position} + 10000` })
      .where(inArray(loadRateItem.id, [...kept]));
  }
  for (const [i, p] of planned.entries()) {
    const values = {
      position: i + 1,
      type: p.values.type,
      description: p.values.description,
      amount: amountColumn(Number(p.values.amount)),
    };
    if (p.id !== null && kept.has(p.id)) {
      await tx.update(loadRateItem).set(values).where(eq(loadRateItem.id, p.id));
    } else {
      await tx.insert(loadRateItem).values({ ...(p.id === null ? {} : { id: p.id }), loadId, ...values });
    }
  }
  return true;
}

async function writeRateItems(tx: Tx, loadId: string, list: RateItemInput[]): Promise<boolean> {
  const { before, planned } = await planRateItems(tx, loadId, list);
  return applyRateItems(tx, loadId, before, planned);
}

// The live invoice billing each of these revenue lines (RC3): a line is on at
// most one invoice that is not void.
export async function billedLines(
  db: Pick<Tx, "select">,
  rateItemIds: string[],
): Promise<Map<string, { invoiceId: string; invoiceNumber: string }>> {
  if (!rateItemIds.length) return new Map();
  const rows = await db
    .select({
      rateItemId: invoiceLine.rateItemId,
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
    })
    .from(invoiceLine)
    .innerJoin(invoice, eq(invoice.id, invoiceLine.invoiceId))
    .where(and(inArray(invoiceLine.rateItemId, rateItemIds), isNull(invoice.voidedAt)));
  return new Map(
    rows.flatMap((r) =>
      r.rateItemId === null
        ? []
        : [[r.rateItemId, { invoiceId: r.invoiceId, invoiceNumber: r.invoiceNumber }]],
    ),
  );
}

export const rateItemsOf = (tx: Tx, loadId: string) =>
  tx.select().from(loadRateItem).where(eq(loadRateItem.loadId, loadId)).orderBy(asc(loadRateItem.position));

// ---- loads ----

export async function createLoad(
  tx: Tx,
  actor: SignedIn,
  input: LoadInput,
  now = new Date(),
): Promise<LoadRecord> {
  const kind = input.kind ?? "freight";
  if (kind === "administrative" && input.stops?.length) {
    throw loadHasStops("An administrative load has no stops");
  }
  await customerFor(tx, input.customerId, true);
  const loadNumber = input.loadNumber ?? (await nextLoadNumber(tx, now));
  const [row] = await guardNumber(
    tx
      .insert(load)
      .values({
        loadNumber,
        customerId: input.customerId,
        kind,
        customerRef: input.customerRef ?? null,
        commodity: input.commodity ?? null,
        weightLbs: input.weightLbs ?? null,
        pieceCount: input.pieceCount ?? null,
        equipmentType: input.equipmentType ?? null,
        miles: milesColumn(input.miles ?? null),
        milesSource: input.miles == null ? null : "entered",
        cargoValue: moneyColumn(input.cargoValue ?? null),
        hazmat: input.hazmat ?? false,
        specialInstructions: input.specialInstructions ?? null,
        notes: input.notes ?? null,
        arrivalGraceMinutes: input.arrivalGraceMinutes ?? null,
        tags: input.tags ?? [],
        createdBy: actor.principalId,
      })
      .returning({ id: load.id, loadNumber: load.loadNumber }),
  );
  if (!row) throw new Error("createLoad: insert returned no row");
  if (input.stops?.length) await writeStops(tx, row.id, input.stops, new Map());
  if (input.rateItems?.length) await writeRateItems(tx, row.id, input.rateItems);
  // The customer's tracking defaults and contacts (R26, B5, B17).
  await seedFromCustomer(tx, actor, row.id, input.customerId, false);
  loadEvent(tx, actor, "created", row.id, { loadNumber: row.loadNumber });
  return (await findLoad(tx, row.id)) as LoadRecord;
}

export async function lockLoad(tx: Tx, id: string): Promise<LoadRow | undefined> {
  const [row] = await tx.select().from(load).where(eq(load.id, id)).for("update");
  return row;
}

const refuseIfInvoiced = (row: LoadRow, changed: string[]) => {
  const closed = changed.filter((f) => !OPEN_AFTER_INVOICE.has(f));
  if (row.invoiceId !== null && closed.length) {
    throw loadInvoiced(`The load is invoiced, so ${closed.join(", ")} cannot change; void the invoice first`);
  }
};

// The load as it is after the patch, or undefined when there is none. Only
// the fields given change. A patch that changes nothing writes nothing.
export async function updateLoad(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: LoadPatch,
): Promise<LoadRecord | undefined> {
  const before = await lockLoad(tx, id);
  if (!before) return undefined;
  const was = await lockedRecord(tx, id);
  const next: Partial<LoadRow> = {};
  const changed: string[] = [];
  for (const key of PLAIN) {
    const value = patch[key];
    if (value !== undefined && value !== before[key]) {
      (next as Record<string, unknown>)[key] = value;
      changed.push(key);
    }
  }
  if (patch.miles !== undefined && !sameMiles(milesColumn(patch.miles), before.miles)) {
    next.miles = milesColumn(patch.miles);
    next.milesSource = patch.miles === null ? null : "entered";
    changed.push("miles");
  }
  if (patch.cargoValue !== undefined && !sameMiles(moneyColumn(patch.cargoValue), before.cargoValue)) {
    next.cargoValue = moneyColumn(patch.cargoValue);
    changed.push("cargoValue");
  }
  if (patch.tags !== undefined && patch.tags.join("\u0000") !== before.tags.join("\u0000")) {
    next.tags = patch.tags;
    changed.push("tags");
  }
  if (patch.kind !== undefined && patch.kind !== before.kind) {
    throw loadKindFixed(
      "A load's kind is set when it is created; cancel this load and create one of the other kind",
    );
  }
  if (patch.customerId !== undefined && patch.customerId !== before.customerId) {
    next.customerId = patch.customerId;
    changed.push("customerId");
  }
  // Refuse before writing anything a closed load must not get.
  const touchesStops = patch.stops !== undefined;
  const touchesRates = patch.rateItems !== undefined;
  refuseIfInvoiced(before, changed);
  if (next.customerId) await customerFor(tx, next.customerId, true);
  const kind = before.kind;
  let stopsChanged = false;
  if (touchesStops) {
    if (before.invoiceId !== null) {
      // Only an edit that changes nothing gets past an invoiced load.
      stopsChanged = await writeStopsOrRefuse(tx, before, patch.stops as StopInput[]);
    } else {
      stopsChanged = await writeStops(tx, id, patch.stops as StopInput[], new Map());
    }
    if (stopsChanged) changed.push("stops");
  }
  if (kind === "administrative") {
    const [stop] = await tx
      .select({ id: loadStop.id })
      .from(loadStop)
      .where(eq(loadStop.loadId, id))
      .limit(1);
    if (stop) throw loadHasStops("An administrative load has no stops; remove them first");
  }
  if (touchesRates) {
    const plan = await planRateItems(tx, id, patch.rateItems as RateItemInput[]);
    // An unchanged list (ids given or not) is no change, wherever the load stands.
    if (unchanged(plan.before, plan.planned))
      plan.planned = plan.before.map((r) => ({ id: r.id, values: r }));
    // A line a live invoice bills stays as it is, wherever the load stands;
    // the others (lines added after billing, for a supplemental invoice) can
    // change (RC3).
    const billed = await billedLines(
      tx,
      plan.before.map((r) => r.id),
    );
    for (const prior of plan.before.filter((r) => billed.has(r.id))) {
      const kept = plan.planned.find((p) => p.id === prior.id);
      if (!kept || !sameRate(prior, kept.values)) {
        throw loadInvoiced(
          `Revenue line ${prior.id} is billed on invoice ${billed.get(prior.id)?.invoiceNumber}; void that invoice to change or remove it`,
        );
      }
    }
    if (await applyRateItems(tx, id, plan.before, plan.planned)) changed.push("rateItems");
  }
  if (!changed.length) return was;
  if (Object.keys(next).length) {
    await guardNumber(tx.update(load).set(next).where(eq(load.id, id)));
  } else {
    // Only stops or revenue lines changed: the load's updatedAt still moves.
    await tx.update(load).set({ updatedAt: new Date() }).where(eq(load.id, id));
  }
  if (next.customerId) await seedFromCustomer(tx, actor, id, next.customerId, true);
  return loadUpdated(tx, actor, was, changed);
}

// Brings the miles nobody entered on an open load in step with the truck route
// over its planned stops, as fillTripMiles does a trip's.
export async function fillLoadMiles(tx: Tx, id: string, fills: Fills): Promise<LoadRecord | undefined> {
  const before = await lockLoad(tx, id);
  if (!before) return undefined;
  const was = await lockedRecord(tx, id);
  if (!loadStillAsked(was)) return undefined;
  const legs = (await loadRoutesOf(tx, [id])).get(id) ?? [];
  const to = refill(loadFieldOf(before, legs, was.stops.at(-1)?.type === "delivery"), fills);
  if (!to) return undefined;
  await tx
    .update(load)
    .set({ miles: milesColumn(to.miles), milesSource: to.miles === null ? null : "calculated" })
    .where(eq(load.id, id));
  return loadUpdated(tx, { kind: "system" }, was, ["miles"], { source: "route" });
}

// On an invoiced load, a stops list is accepted only when it changes nothing.
async function writeStopsOrRefuse(tx: Tx, before: LoadRow, list: StopInput[]): Promise<boolean> {
  await tx.execute(sql`savepoint load_stops_check`);
  const changed = await writeStops(tx, before.id, list, new Map());
  if (changed) {
    await tx.execute(sql`rollback to savepoint load_stops_check`);
    refuseIfInvoiced(before, ["stops"]);
  }
  await tx.execute(sql`release savepoint load_stops_check`);
  return false;
}

// One stop changed in place: the same as listing every stop with this one
// edited. Undefined when the load or the stop does not exist.
export async function updateStop(
  tx: Tx,
  actor: SignedIn,
  loadId: string,
  stopId: string,
  edit: StopEdit,
): Promise<LoadRecord | undefined> {
  const before = await lockLoad(tx, loadId);
  if (!before) return undefined;
  const stops = await tx
    .select({ id: loadStop.id })
    .from(loadStop)
    .where(eq(loadStop.loadId, loadId))
    .orderBy(asc(loadStop.position));
  if (!stops.some((s) => s.id === stopId)) return undefined;
  return updateLoad(tx, actor, loadId, {
    stops: stops.map((s) => (s.id === stopId ? { ...edit, id: s.id } : { id: s.id })),
  });
}

export type Cancellation = { reason: CancelReason; note?: string | null | undefined };

// Cancel the load, or change why it was cancelled. An invoiced load is
// refused: void the invoice first.
export async function cancelLoad(
  tx: Tx,
  actor: SignedIn,
  id: string,
  c: Cancellation,
  now = new Date(),
): Promise<LoadRecord | undefined> {
  const before = await lockLoad(tx, id);
  if (!before) return undefined;
  if (before.invoiceId !== null) throw loadInvoiced("The load is invoiced; void the invoice first");
  const note = c.note ?? null;
  if (c.reason === "other" && note === null)
    throw badInput("note: a cancellation for reason other needs a note");
  const fresh = before.cancelledAt === null;
  const onTrip = fresh ? await loadOnLiveTrip(tx, id) : null;
  if (onTrip) {
    throw loadOnTrip(
      `Trip ${onTrip} carries this load; cancel that trip (a TONU is a trip cancellation) or take the load's stops off it first`,
    );
  }
  if (!fresh && before.cancelReason === c.reason && before.cancelNote === note) return findLoad(tx, id);
  const was = await lockedRecord(tx, id);
  if (fresh) {
    // Keep the booked lines, so replacing them (with a TONU fee, say) loses nothing.
    const lines = await rateItemsOf(tx, id);
    await tx.delete(loadBookedRateItem).where(eq(loadBookedRateItem.loadId, id));
    if (lines.length) {
      await tx.insert(loadBookedRateItem).values(
        // A booked line keeps the id of the line it copies, so reinstating
        // brings that line back under the same id.
        lines.map((r) => ({
          id: r.id,
          loadId: id,
          position: r.position,
          type: r.type,
          description: r.description,
          amount: r.amount,
        })),
      );
    }
  }
  await tx
    .update(load)
    .set({
      cancelReason: c.reason,
      cancelNote: note,
      ...(fresh ? { cancelledAt: now, cancelledBy: actor.principalId } : {}),
    })
    .where(eq(load.id, id));
  return loadUpdated(tx, actor, was, fresh ? ["status", "cancellation"] : ["cancellation"]);
}

// Undo a cancellation. A load that is not cancelled is left as it is. The
// booked lines come back as the load's lines, under their own ids; when that
// changes the lines (a TONU fee replaced them, say), mayChangeRates runs first
// and throws when the caller may not set revenue lines (rates:write).
export async function reinstateLoad(
  tx: Tx,
  actor: SignedIn,
  id: string,
  mayChangeRates: () => void,
): Promise<LoadRecord | undefined> {
  const before = await lockLoad(tx, id);
  if (!before) return undefined;
  if (before.cancelledAt === null) return findLoad(tx, id);
  if (before.invoiceId !== null) throw loadInvoiced("The load is invoiced; void the invoice first");
  const was = await lockedRecord(tx, id);
  const booked = await tx
    .select()
    .from(loadBookedRateItem)
    .where(eq(loadBookedRateItem.loadId, id))
    .orderBy(asc(loadBookedRateItem.position));
  const lines = await rateItemsOf(tx, id);
  const planned: PlannedLine[] = booked.map((r) => ({
    id: r.id,
    values: { type: r.type, description: r.description, amount: r.amount },
  }));
  // Lines that already read as the booked ones stay as they are, ids and all.
  const same = lines.length === booked.length && booked.every((r, i) => sameRate(lines[i] as RateItemRow, r));
  if (!same) mayChangeRates();
  await guardNumber(
    tx
      .update(load)
      .set({ cancelledAt: null, cancelledBy: null, cancelReason: null, cancelNote: null })
      .where(eq(load.id, id)),
  );
  await tx.delete(loadBookedRateItem).where(eq(loadBookedRateItem.loadId, id));
  const restored = !same && (await applyRateItems(tx, id, lines, planned));
  return loadUpdated(
    tx,
    actor,
    was,
    restored ? ["status", "cancellation", "rateItems"] : ["status", "cancellation"],
  );
}

// False when there is no such load. An invoiced load cannot be deleted, nor
// one that was ever invoiced (its voided invoices keep naming it), nor one a
// trip uses (cancelled trips included: they are history).
export async function deleteLoad(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  const before = await lockLoad(tx, id);
  if (!before) return false;
  if (before.invoiceId !== null) throw loadInvoiced("The load is invoiced; it cannot be deleted");
  const [billed] = await tx
    .select({ id: invoiceLoad.invoiceId })
    .from(invoiceLoad)
    .where(eq(invoiceLoad.loadId, id))
    .limit(1);
  if (billed)
    throw loadInvoiced("The load was invoiced before, and its voided invoice is kept; cancel it instead");
  if (before.cancelledAt !== null) {
    throw loadCancelled("A cancelled load is kept as a record; only an open load is deleted");
  }
  const [stated] = await tx
    .select({ id: carrierStatementLine.statementId })
    .from(carrierStatementLine)
    .where(eq(carrierStatementLine.loadId, id))
    .limit(1);
  if (stated) throw loadInvoiced("A carrier's statement names the load; take it off there, or cancel it");
  try {
    await tx.delete(load).where(eq(load.id, id));
  } catch (err) {
    if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) {
      throw loadOnTrip("A trip uses this load; take its stops off the trip (or delete the trip) first");
    }
    throw err;
  }
  loadEvent(tx, actor, "deleted", id, { loadNumber: before.loadNumber });
  return true;
}

// ---- reads ----

const loadColumns = {
  row: load,
  customerName: customer.name,
  customerGrace: customer.arrivalGraceMinutes,
  invoice: {
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    invoicedOn: invoice.invoicedOn,
    dueOn: invoice.dueOn,
    status: invoice.status,
  },
};

type LoadJoinRow = {
  row: LoadRow;
  customerName: string;
  customerGrace: number | null;
  invoice: LoadInvoiceRow | null;
};

async function withChildren(db: Pick<Tx, "select">, rows: LoadJoinRow[]): Promise<LoadRecord[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.row.id);
  const stops = await db
    .select({
      stop: loadStop,
      facilityName: facility.name,
      facilityCity: facility.city,
      facilityState: facility.state,
      hours: facility.hours,
      facilityZone: facility.timezone,
      appointmentRequired: facility.appointmentRequired,
    })
    .from(loadStop)
    .innerJoin(facility, eq(facility.id, loadStop.facilityId))
    .where(inArray(loadStop.loadId, ids))
    .orderBy(asc(loadStop.loadId), asc(loadStop.position));
  const rates = await db
    .select()
    .from(loadRateItem)
    .where(inArray(loadRateItem.loadId, ids))
    .orderBy(asc(loadRateItem.loadId), asc(loadRateItem.position));
  const billed = await billedLines(
    db,
    rates.map((r) => r.id),
  );
  const booked = await db
    .select()
    .from(loadBookedRateItem)
    .where(inArray(loadBookedRateItem.loadId, ids))
    .orderBy(asc(loadBookedRateItem.loadId), asc(loadBookedRateItem.position));
  const covered = await coverageOf(db, ids);
  const delivered = await deliveredAtOf(
    db,
    rows.filter((r) => r.row.kind === "freight").map((r) => r.row.id),
  );
  return rows.map(({ row, customerName, customerGrace, invoice: bill }) => ({
    ...row,
    customerName,
    customerGrace,
    invoice: bill,
    deliveredAt: delivered.get(row.id) ?? null,
    stops: stops
      .filter((s) => s.stop.loadId === row.id)
      .map((s) => ({
        ...s.stop,
        facilityName: s.facilityName,
        facilityCity: s.facilityCity,
        facilityState: s.facilityState,
        site: {
          hours: s.hours,
          appointmentRequired: s.appointmentRequired,
          zone: s.facilityZone ?? s.stop.timezone,
        },
        trip: covered.get(s.stop.id) ?? null,
      })),
    rateItems: rates
      .filter((r) => r.loadId === row.id)
      .map((r) => ({ ...r, billedOn: billed.get(r.id) ?? null })),
    bookedRateItems: booked.filter((r) => r.loadId === row.id),
  }));
}

export async function findLoad(db: Pick<Tx, "select">, id: string): Promise<LoadRecord | undefined> {
  const rows = await db
    .select(loadColumns)
    .from(load)
    .innerJoin(customer, eq(customer.id, load.customerId))
    .leftJoin(invoice, eq(invoice.id, load.invoiceId))
    .where(eq(load.id, id));
  return (await withChildren(db, rows))[0];
}

// That a stop's appointment starts on a local day between two (YYYY-MM-DD,
// both included), each stop in its own zone: one range of moments per zone
// among the first stops that could match, a day either side in UTC.
async function pickupBetween(db: Pick<Tx, "select">, from?: string, to?: string): Promise<SQL> {
  const at = loadStop.appointmentStart;
  const day = sql`interval '1 day'`;
  const near = await db
    .select({ zone: loadStop.timezone })
    .from(loadStop)
    .where(
      and(
        eq(loadStop.position, 1),
        isNotNull(at),
        from ? sql`${at} >= ${dayStart(from, "UTC")} - ${day}` : undefined,
        to ? sql`${at} < ${dayEnd(to, "UTC")} + ${day}` : undefined,
      ),
    )
    .groupBy(loadStop.timezone);
  const ranges = near.map(({ zone }) =>
    and(
      eq(loadStop.timezone, zone),
      isNotNull(at),
      from ? sql`${at} >= ${dayStart(from, zone)}` : undefined,
      to ? sql`${at} < ${dayEnd(to, zone)}` : undefined,
    ),
  );
  return or(...ranges) ?? sql`false`;
}

// When a load's first or last stop is to be served.
const appointmentOf = (way: SQL) => sql`(select ls.appointment_start from ${loadStop} ls
  where ls.load_id = ${load}.id order by ls.position ${way} limit 1)`;

// What the list can be sorted by (src/http/sorting.ts).
const LOAD_SORTS = {
  loadNumber: [naturally(load.loadNumber)],
  customerName: [naturally(customer.name)],
  firstAppointment: [byInstant(appointmentOf(sql`asc`))],
  lastAppointment: [byInstant(appointmentOf(sql`desc`))],
  rateTotal: [
    byAmount(sql`(select coalesce(sum(r.amount), 0) from ${loadRateItem} r where r.load_id = ${load}.id)`),
  ],
};

export async function listLoads(
  db: Pick<Tx, "select">,
  q: Paging &
    Place & {
      statuses?: LoadStatus[] | undefined;
      // etas: trips' ETAs count towards a load's span.
      window?: (TimeWindow & { etas: boolean }) | undefined;
      customerId?: string | undefined;
      facilityId?: string | undefined;
      tag?: string | undefined;
      q?: string | undefined;
      // Dates (YYYY-MM-DD) the first pickup's appointment falls between, both
      // ends included, in the stop's own time zone. The first stop is always a
      // pickup (D4), so it is the stop at position 1.
      pickupFrom?: string | undefined;
      pickupTo?: string | undefined;
      // Only the loads on this driver's or truck's trips (own reach), or none.
      carrier?: { driverId: string } | { truckId: string } | "none" | undefined;
    },
): Promise<Listed<LoadRecord>> {
  if (q.carrier === "none") return nothingListed(q);
  const pickedUp = q.pickupFrom || q.pickupTo ? await pickupBetween(db, q.pickupFrom, q.pickupTo) : undefined;
  const filters = and(
    q.carrier ? carriedBy(db, load.id, q.carrier) : undefined,
    q.statuses ? inArray(load.status, q.statuses) : undefined,
    q.window ? inWindow(q.window, new Date(), q.window.etas) : undefined,
    q.customerId ? eq(load.customerId, q.customerId) : undefined,
    q.facilityId
      ? exists(
          db
            .select({ one: sql`1` })
            .from(loadStop)
            .where(and(eq(loadStop.loadId, load.id), eq(loadStop.facilityId, q.facilityId))),
        )
      : undefined,
    q.tag ? sql`${load.tags} @> array[${q.tag}]::text[]` : undefined,
    q.q ? loadMatches(q.q) : undefined,
    pickedUp
      ? exists(
          db
            .select({ one: sql`1` })
            .from(loadStop)
            .where(and(eq(loadStop.loadId, load.id), eq(loadStop.position, 1), pickedUp)),
        )
      : undefined,
  );
  const by = sorting(load.id, LOAD_SORTS, q);
  const rows = await db
    .select({ ...loadColumns, key: by.key })
    .from(load)
    .innerJoin(customer, eq(customer.id, load.customerId))
    .leftJoin(invoice, eq(invoice.id, load.invoiceId))
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await withChildren(db, rows),
    total: await countOf(db, q, load, filters),
    ...sortedBy(q, rows),
  };
}
