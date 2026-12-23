import type { AppointmentKind, PlanState, PlanStop, TripPlan } from "../db/schema/index.js";
import { formatInZone } from "../loads/time.js";
import type { TripRecord } from "./store.js";

// What a trip's crew is told of it, and how two versions of that differ
// (docs/design/trip-changes.md). Pure: no database, no clock.

export const HOLDING: readonly string[] = ["dispatched", "in_transit"];

export const PLAN_CHANGES = [
  "truck",
  "trailers",
  "drivers",
  "trip_notes",
  "stop_added",
  "stop_removed",
  "stop_order",
  "stop_type",
  "stop_name",
  "facility",
  "address",
  "appointment",
  "service_type",
  "reference",
  "hazmat",
  "instructions",
] as const;
export type PlanChangeKind = (typeof PLAN_CHANGES)[number];

// One side of a change: words, or for an appointment (and a stop added or
// removed) its times, local to the stop, the zone they are in, and its kind.
export type PlanValue = {
  text: string | null;
  start: string | null;
  end: string | null;
  timezone: string | null;
  appointmentKind: AppointmentKind | null;
};
export type PlanChange = {
  what: PlanChangeKind;
  stopId: string | null;
  stopName: string | null;
  stopType: PlanStop["type"] | null;
  // Null: there was, or now is, nothing.
  was: PlanValue | null;
  now: PlanValue | null;
};

export function grouped<T>(rows: readonly T[], keyOf: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(keyOf(row));
    if (list) list.push(row);
    else out.set(keyOf(row), [row]);
  }
  return out;
}

const joined = (parts: Array<string | null | undefined>, by: string) =>
  parts.filter((p) => p != null && p !== "").join(by);

// Undefined for a trip that is with nobody and never was: planned, or done.
export function planOf(t: TripRecord): TripPlan | undefined {
  const state: PlanState | undefined = HOLDING.includes(t.status)
    ? "under_way"
    : t.status === "cancelled"
      ? t.cancelReason === "tonu"
        ? "tonu"
        : "cancelled"
      : t.status === "assigned" || t.status === "planned"
        ? "taken_back"
        : undefined;
  if (!state) return undefined;
  return {
    state,
    truck: t.truck && { id: t.truck.id, unitNumber: t.truck.unitNumber },
    trailers: t.trailers.map(({ id, unitNumber }) => ({ id, unitNumber })),
    drivers: t.drivers.map(({ id, name }) => ({ id, name })),
    notes: t.notes ?? "",
    stops: t.stops
      .filter((s) => s.skippedAt === null)
      .map((s) => ({
        id: s.id,
        type: s.type,
        name: s.label ?? s.loadStop?.label ?? s.place.name,
        facility: {
          id: s.place.id,
          name: s.place.name,
          address: joined([s.directions.address.line1, s.directions.address.line2], ", "),
          city: s.place.city,
          state: s.place.state,
          postalCode: s.directions.address.postalCode,
        },
        zone: s.zone,
        start: s.plannedStart?.toISOString() ?? null,
        end: s.plannedEnd?.toISOString() ?? null,
        appointmentKind: s.appointmentKind,
        serviceType: s.serviceType,
        reference: s.loadStop?.reference ?? null,
        hazmat: s.loadStop?.hazmat ?? false,
        instructions: joined(
          [s.loadStop?.specialInstructions, s.notes, s.directions.driverInstructions],
          "\n",
        ),
      })),
  };
}

// The trip itself has the whole text.
const MAX_TEXT = 1000;
const clip = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);
const words = (text: string | null): PlanValue | null =>
  text ? { text: clip(text), start: null, end: null, timezone: null, appointmentKind: null } : null;

const times = (s: PlanStop, text: string | null = null): PlanValue => {
  const at = (iso: string | null) => (iso ? formatInZone(new Date(iso), s.zone) : null);
  return {
    text,
    start: at(s.start),
    end: at(s.end),
    timezone: s.zone,
    appointmentKind: s.appointmentKind,
  };
};
const place = (s: PlanStop) => joined([s.facility.name, s.facility.city, s.facility.state], ", ");
const units = (list: Array<{ unitNumber: string }>) => list.map((u) => u.unitNumber).join(", ");
const ids = (list: Array<{ id: string }>) => list.map((x) => x.id).join();

// What somebody who knew `was` must be told to know `now`: the equipment and
// the trip's notes, then stop by stop in their order. Stops in `behind` (left
// already) are no news. Whether the trip is still theirs is not said here.
export function changesBetween(was: TripPlan, now: TripPlan, behind: ReadonlySet<string>): PlanChange[] {
  const out: PlanChange[] = [];
  const add = (what: PlanChangeKind, a: PlanValue | null, b: PlanValue | null, stop?: PlanStop) =>
    out.push({
      what,
      stopId: stop?.id ?? null,
      stopName: stop?.name ?? null,
      stopType: stop?.type ?? null,
      was: a,
      now: b,
    });
  if (was.truck?.id !== now.truck?.id)
    add("truck", words(was.truck?.unitNumber ?? null), words(now.truck?.unitNumber ?? null));
  if (ids(was.trailers) !== ids(now.trailers))
    add("trailers", words(units(was.trailers)), words(units(now.trailers)));
  // Which of a team is named first is no news.
  const crew = (p: TripPlan) =>
    p.drivers
      .map((d) => d.id)
      .sort()
      .join();
  const names = (p: TripPlan) => words(p.drivers.map((d) => d.name).join(", "));
  if (crew(was) !== crew(now)) add("drivers", names(was), names(now));
  if (was.notes !== now.notes) add("trip_notes", words(was.notes), words(now.notes));
  const before = new Map(was.stops.map((s) => [s.id, s]));
  const after = new Set(now.stops.map((s) => s.id));
  for (const s of now.stops) {
    if (behind.has(s.id)) continue;
    const old = before.get(s.id);
    if (!old) {
      add("stop_added", null, times(s, place(s)), s);
      continue;
    }
    if (old.type !== s.type) add("stop_type", words(old.type), words(s.type), s);
    if (old.facility.id !== s.facility.id) add("facility", words(place(old)), words(place(s)), s);
    else {
      const full = (x: PlanStop) =>
        joined(
          [x.facility.address, x.facility.city, joined([x.facility.state, x.facility.postalCode], " ")],
          ", ",
        );
      if (old.name !== s.name) add("stop_name", words(old.name), words(s.name), s);
      if (full(old) !== full(s)) add("address", words(full(old)), words(full(s)), s);
    }
    const [a, b] = [times(old), times(s)];
    if (a.start !== b.start || a.end !== b.end || a.appointmentKind !== b.appointmentKind)
      add("appointment", a, b, s);
    if (old.serviceType !== s.serviceType)
      add("service_type", words(old.serviceType), words(s.serviceType), s);
    if (old.reference !== s.reference) add("reference", words(old.reference), words(s.reference), s);
    if (old.hazmat !== s.hazmat)
      add("hazmat", words(old.hazmat ? "yes" : "no"), words(s.hazmat ? "yes" : "no"), s);
    if (old.instructions !== s.instructions)
      add("instructions", words(old.instructions), words(s.instructions), s);
  }
  for (const s of was.stops)
    if (!after.has(s.id) && !behind.has(s.id)) add("stop_removed", times(s, place(s)), null, s);
  const kept = (a: PlanStop[], b: { has(id: string): boolean }) =>
    a.filter((s) => b.has(s.id) && !behind.has(s.id));
  const [order, next] = [kept(was.stops, after), kept(now.stops, before)];
  if (ids(order) !== ids(next)) {
    const list = (stops: PlanStop[]) => words(stops.map((s) => s.name).join("\n"));
    add("stop_order", list(order), list(next));
  }
  return out;
}

// What waits for a driver's confirmation. reassigned: the trip is no longer
// theirs. The rest: it is over, or was taken back, for everyone on it.
export const TO_CONFIRM = ["changed", "taken_back", "cancelled", "tonu", "reassigned"] as const;
export type ToConfirm = (typeof TO_CONFIRM)[number];
export type News = { what: ToConfirm; changes: PlanChange[] };

// What a driver who knew one version has not been told of another; null:
// nothing. One taken off the trip is told that and no more.
export function newsFor(
  driverId: string,
  knew: TripPlan,
  now: TripPlan,
  behind: ReadonlySet<string>,
): News | null {
  const on = (p: TripPlan) => p.drivers.some((d) => d.id === driverId);
  // They know it is not with them: being sent it again starts over (settlePlans).
  if (knew.state !== "under_way" || !on(knew)) return null;
  if (!on(now)) return { what: "reassigned", changes: [] };
  if (now.state !== "under_way") return { what: now.state, changes: [] };
  const changes = changesBetween(knew, now, behind);
  return changes.length ? { what: "changed", changes } : null;
}
