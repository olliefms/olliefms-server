import { and, arrayContains, eq, ilike, isNotNull, isNull, ne, or } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type FacilityContact,
  type FacilityHours,
  facility,
  type GeocodeStatus,
  type LatLng,
  terminal,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import type { AddressQuery, GeocodeMatch } from "../geocoding/geocoder.js";
import { stateTimeZone } from "../geocoding/stateZones.js";
import { timeZoneAt } from "../geocoding/timezone.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf } from "../http/fields.js";
import { countOf, type Paging } from "../http/pagination.js";
import { facilityInUse, Problem } from "../http/problems.js";
import { naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { enqueue } from "../jobs/queue.js";
import type { FacilityAddress } from "../policy/facilities.js";
import { lockTerminals } from "../terminals/store.js";
import { askPlans } from "../trips/planJob.js";
import { metersOutside } from "./polygon.js";

// Every write to the facility table. Each runs in its caller's transaction and
// queues its events, which are written at commit.

export type FacilityRow = typeof facility.$inferSelect;

export type FacilityInput = {
  name: string;
  address: FacilityAddress;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  timezone?: string | null | undefined;
  geofenceRadiusMeters?: number | null | undefined;
  geofencePolygon?: LatLng[] | null | undefined;
  hours?: FacilityHours | null | undefined;
  appointmentRequired?: boolean | null | undefined;
  notes?: string | null | undefined;
  driverInstructions?: string | null | undefined;
  tags?: string[] | undefined;
  contacts?: FacilityContact[] | undefined;
};

export type FacilityPatch = { [K in keyof FacilityInput]?: FacilityInput[K] | undefined } & {
  archived?: boolean | undefined;
};

// The background job that geocodes a facility (src/facilities/geocode.ts).
export const GEOCODE_JOB = "facility.geocode";
export const GEOCODE_JOB_ATTEMPTS = 10;

// Queues a geocode of the facility's address. One waits per facility at most:
// queueing again while one waits runs it now with its attempts reset.
export const queueGeocode = (tx: Tx, id: string) =>
  enqueue(tx, {
    kind: GEOCODE_JOB,
    payload: { facilityId: id },
    dedupeKey: `${GEOCODE_JOB}:${id}`,
    maxAttempts: GEOCODE_JOB_ATTEMPTS,
  });

type GeocodeColumns = Pick<
  FacilityRow,
  "lat" | "lng" | "geocodeStatus" | "geocodeSource" | "geocodedAddress" | "geocodedAt"
>;

// Coordinates and where they came from, for each way a facility gets them.
const located = {
  awaiting: (status: Exclude<GeocodeStatus, "geocoded" | "manual">): GeocodeColumns => ({
    lat: null,
    lng: null,
    geocodeStatus: status,
    geocodeSource: null,
    geocodedAddress: null,
    geocodedAt: null,
  }),
  manual: (lat: number, lng: number): GeocodeColumns => ({
    lat,
    lng,
    geocodeStatus: "manual",
    geocodeSource: null,
    geocodedAddress: null,
    geocodedAt: null,
  }),
  geocoded: (m: GeocodeMatch, at: Date): GeocodeColumns => ({
    lat: m.lat,
    lng: m.lng,
    geocodeStatus: "geocoded",
    geocodeSource: m.source,
    geocodedAddress: m.matchedAddress || null,
    geocodedAt: at,
  }),
};

// The time zone a facility should have: one set by hand stays; otherwise it is
// the zone at its coordinates; without them, its state's zone when the state
// has only one (provisional, review D7); otherwise none.
function zoneFor(
  manual: string | null,
  coords: { lat: number | null; lng: number | null },
  place: { country: string; state: string },
): Pick<FacilityRow, "timezone" | "timezoneSource"> {
  if (manual !== null) return { timezone: manual, timezoneSource: "manual" };
  const zone = coords.lat !== null && coords.lng !== null ? timeZoneAt(coords.lat, coords.lng) : null;
  if (zone !== null) return { timezone: zone, timezoneSource: "coordinates" };
  const provisional = stateTimeZone(place.country, place.state);
  return { timezone: provisional, timezoneSource: provisional === null ? null : "state" };
}

// The address as the geocoder is asked it.
export const addressQueryOf = (row: FacilityRow): AddressQuery => ({
  line1: row.addressLine1,
  city: row.city,
  state: row.state,
  postalCode: row.postalCode,
  country: row.country,
});

const sameQuery = (a: AddressQuery, b: AddressQuery) =>
  a.line1 === b.line1 &&
  a.city === b.city &&
  a.state === b.state &&
  a.postalCode === b.postalCode &&
  a.country === b.country;

// A geofence this far from the coordinates is of some other place.
const POLYGON_FROM_COORDINATES_M = 5_000;

function assertPolygonNear(polygon: LatLng[] | null, at: { lat: number | null; lng: number | null }) {
  if (!polygon || at.lat === null || at.lng === null) return;
  if (metersOutside(polygon, { lat: at.lat, lng: at.lng }) > POLYGON_FROM_COORDINATES_M) {
    throw new Problem(
      400,
      "validation",
      "Bad Request",
      "geofencePolygon: more than 5 km from the facility's coordinates; correct one or the other",
    );
  }
}

const event = (
  tx: Tx,
  actor: SignedIn | { kind: "system" },
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type, entityKind: "facility", entityId: id, actor, payload });

// Coordinates given are kept as set by hand; without them the address is
// queued to be geocoded. A time zone given is kept; without one it is looked up
// from the coordinates, when there are any.
export async function createFacility(tx: Tx, actor: SignedIn, input: FacilityInput): Promise<FacilityRow> {
  const where =
    input.lat != null && input.lng != null
      ? located.manual(input.lat, input.lng)
      : located.awaiting("pending");
  assertPolygonNear(input.geofencePolygon ?? null, where);
  const [row] = await tx
    .insert(facility)
    .values({
      name: input.name,
      ...addressColumns(input.address),
      ...where,
      ...zoneFor(input.timezone ?? null, where, input.address),
      geofenceRadiusMeters: input.geofenceRadiusMeters ?? null,
      geofencePolygon: input.geofencePolygon ?? null,
      hours: input.hours ?? null,
      appointmentRequired: input.appointmentRequired ?? null,
      notes: input.notes ?? null,
      driverInstructions: input.driverInstructions ?? null,
      tags: input.tags ?? [],
      contacts: input.contacts ?? [],
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("createFacility: insert returned no row");
  if (row.geocodeStatus === "pending") await queueGeocode(tx, row.id);
  event(tx, actor, "facility.created", row.id, { name: row.name });
  return row;
}

// JSON with every object's keys sorted. jsonb keeps keys in its own order
// (shorter first), not the order they were written in, so a stored value and
// the same value from a request compare equal only in this form.
const canonical = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
  );
};
const sameJson = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

const addressColumns = (a: FacilityAddress) => ({
  addressLine1: a.line1,
  addressLine2: a.line2,
  city: a.city,
  state: a.state,
  postalCode: a.postalCode,
  country: a.country,
});

// The names payload.changed uses: the address parts are one field.
const CHANGE_NAMES: Record<string, string> = {
  archivedAt: "archived",
  movedAt: "address",
  lat: "coordinates",
  lng: "coordinates",
  geocodeStatus: "geocode",
  geocodeSource: "geocode",
  geocodedAddress: "geocode",
  geocodedAt: "geocode",
  timezoneSource: "timezone",
  addressLine1: "address",
  addressLine2: "address",
  city: "address",
  state: "address",
  postalCode: "address",
  country: "address",
};

// An active terminal is at the facility: it may not be archived. The facility
// row is locked for update first, so a terminal write that would move onto it
// waits for this transaction and then sees it archived.
async function assertNoActiveTerminal(tx: Tx, facilityId: string) {
  const [at] = await tx
    .select({ id: terminal.id })
    .from(terminal)
    .where(and(eq(terminal.facilityId, facilityId), isNull(terminal.archivedAt)))
    .limit(1);
  if (at) throw facilityInUse("An active terminal is at this facility; move or archive the terminal first");
}

// The facility as it is after the patch, or undefined when there is none. A
// new address without coordinates clears the old ones: they were for the old
// address. A patch that changes nothing writes nothing.
export async function updateFacility(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: FacilityPatch,
  now = new Date(),
): Promise<FacilityRow | undefined> {
  // Before the row lock, in the order terminal writes take them: a new time
  // zone, set by hand or looked up from new coordinates, is handed on to the
  // terminals at the facility.
  if (patch.timezone !== undefined || patch.lat !== undefined || patch.address !== undefined)
    await lockTerminals(tx);
  const [before] = await tx.select().from(facility).where(eq(facility.id, id)).for("update");
  if (!before) return undefined;
  const next: Partial<FacilityRow> = {};
  if (patch.name !== undefined && patch.name !== before.name) next.name = patch.name;
  let moved = false;
  if (patch.address !== undefined) {
    const columns = addressColumns(patch.address);
    for (const [key, value] of Object.entries(columns) as [keyof typeof columns, string | null][]) {
      if (value !== before[key]) {
        Object.assign(next, { [key]: value });
        moved = true;
      }
    }
  }
  // Coordinates given are set by hand. null for both, or a new address without
  // them, clears them and queues a geocode.
  let where: GeocodeColumns | undefined;
  if (patch.lat != null && patch.lng != null) {
    if (patch.lat !== before.lat || patch.lng !== before.lng || before.geocodeStatus !== "manual")
      where = located.manual(patch.lat, patch.lng);
  } else if (patch.lat === null || moved) {
    if (moved || before.lat !== null) where = located.awaiting("pending");
  }
  if (where) Object.assign(next, changedColumns(before, where));
  const coords = where ?? before;
  const manualZone =
    patch.timezone !== undefined
      ? patch.timezone
      : before.timezoneSource === "manual"
        ? before.timezone
        : null;
  const place = { country: next.country ?? before.country, state: next.state ?? before.state };
  Object.assign(next, changedColumns(before, zoneFor(manualZone, coords, place)));
  if (patch.geofenceRadiusMeters !== undefined && patch.geofenceRadiusMeters !== before.geofenceRadiusMeters)
    next.geofenceRadiusMeters = patch.geofenceRadiusMeters;
  // A polygon was drawn around the old address: a move clears it, as it does
  // the coordinates, unless a new one comes with it.
  const relocated = patch.address !== undefined && !sameQuery(addressQueryOf(before), patch.address);
  const polygon =
    patch.geofencePolygon !== undefined ? patch.geofencePolygon : relocated ? null : before.geofencePolygon;
  if (relocated) next.movedAt = new Date();
  if (!sameJson(polygon, before.geofencePolygon)) next.geofencePolygon = polygon;
  if (patch.geofencePolygon !== undefined || patch.lat != null) assertPolygonNear(polygon, coords);
  if (patch.hours !== undefined && !sameJson(patch.hours, before.hours)) next.hours = patch.hours;
  if (patch.appointmentRequired !== undefined && patch.appointmentRequired !== before.appointmentRequired)
    next.appointmentRequired = patch.appointmentRequired;
  if (patch.notes !== undefined && patch.notes !== before.notes) next.notes = patch.notes;
  if (patch.driverInstructions !== undefined && patch.driverInstructions !== before.driverInstructions)
    next.driverInstructions = patch.driverInstructions;
  if (patch.tags !== undefined && !sameJson(patch.tags, before.tags)) next.tags = patch.tags;
  if (patch.contacts !== undefined && !sameJson(patch.contacts, before.contacts))
    next.contacts = patch.contacts;
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    if (patch.archived) await assertNoActiveTerminal(tx, id);
    next.archivedAt = patch.archived ? now : null;
  }
  const changed = changedNames(next);
  if (!changed.length) return before;
  const [row] = await tx.update(facility).set(next).where(eq(facility.id, id)).returning();
  if (!row) throw new Error("updateFacility: update returned no row");
  if (where?.geocodeStatus === "pending") await queueGeocode(tx, row.id);
  await handOnTimeZone(tx, actor, id, next.timezone);
  event(tx, actor, "facility.updated", row.id, changePayload("facility", before, row, changed));
  // What the crews on their way there are told of it.
  if (changed.some((c) => ["name", "address", "driverInstructions"].includes(c)))
    await askPlans(tx, { facilityId: row.id });
  return row;
}

// Terminals follow their facility's time zone, whether set by hand or looked up
// from new coordinates. Clearing it leaves theirs. The caller took
// lockTerminals before the facility row.
async function handOnTimeZone(
  tx: Tx,
  actor: SignedIn | { kind: "system" },
  id: string,
  timezone: string | null | undefined,
) {
  if (!timezone) return;
  // The caller holds lockTerminals, so the zones read here are the ones replaced.
  const previous = await tx
    .select({ id: terminal.id, timezone: terminal.timezone })
    .from(terminal)
    .where(and(eq(terminal.facilityId, id), ne(terminal.timezone, timezone)));
  if (!previous.length) return;
  const was = new Map(previous.map((t) => [t.id, t.timezone]));
  const following = await tx
    .update(terminal)
    .set({ timezone })
    .where(and(eq(terminal.facilityId, id), ne(terminal.timezone, timezone)))
    .returning();
  for (const t of following) {
    writeEvent(tx, {
      type: "terminal.updated",
      entityKind: "terminal",
      entityId: t.id,
      actor,
      payload: changePayload("terminal", { ...t, timezone: was.get(t.id) ?? t.timezone }, t, ["timezone"]),
    });
  }
}

// The columns of want that differ from the row.
function changedColumns(before: FacilityRow, want: Partial<FacilityRow>): Partial<FacilityRow> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(want)) {
    const was = before[key as keyof FacilityRow];
    const same =
      value instanceof Date && was instanceof Date ? value.getTime() === was.getTime() : value === was;
    if (!same) out[key] = value;
  }
  return out as Partial<FacilityRow>;
}

const changedNames = (next: Partial<FacilityRow>) => [
  ...new Set(Object.keys(next).map((key) => CHANGE_NAMES[key] ?? key)),
];

// Forget the coordinates and geocode the address again, whatever they were:
// for an address no geocoder matched, one whose geocoding gave up, or one the
// geocoder placed wrong. A time zone set by hand stays; one looked up from the
// old coordinates falls back to the state's (or none), and a new one is handed
// on to the terminals at the facility, as updateFacility does. Undefined when
// there is no such facility.
export async function regeocodeFacility(
  tx: Tx,
  actor: SignedIn,
  id: string,
): Promise<FacilityRow | undefined> {
  // Before the row lock, in the order terminal writes take them.
  await lockTerminals(tx);
  const [before] = await tx.select().from(facility).where(eq(facility.id, id)).for("update");
  if (!before) return undefined;
  const where = located.awaiting("pending");
  const next = {
    ...changedColumns(before, where),
    ...changedColumns(
      before,
      zoneFor(before.timezoneSource === "manual" ? before.timezone : null, where, before),
    ),
  };
  await queueGeocode(tx, id);
  if (!Object.keys(next).length) return before;
  const [row] = await tx.update(facility).set(next).where(eq(facility.id, id)).returning();
  if (!row) throw new Error("regeocodeFacility: update returned no row");
  await handOnTimeZone(tx, actor, id, next.timezone);
  event(tx, actor, "facility.updated", row.id, changePayload("facility", before, row, changedNames(next)));
  return row;
}

export type GeocodeOutcome =
  | { kind: "match"; match: GeocodeMatch }
  | { kind: "not_found" }
  | { kind: "failed" };

// The geocoder's answer for the address it was asked, written by the system.
// Nothing is written when the facility is gone, no longer waits for a geocode
// (coordinates were set by hand meanwhile), or has a different address now
// (a newer job is queued for that one). True when it was written.
export async function applyGeocode(
  tx: Tx,
  id: string,
  asked: AddressQuery,
  outcome: GeocodeOutcome,
  now = new Date(),
): Promise<boolean> {
  // A match can bring a time zone the terminals at the facility take on.
  if (outcome.kind === "match") await lockTerminals(tx);
  const [before] = await tx.select().from(facility).where(eq(facility.id, id)).for("update");
  if (before?.geocodeStatus !== "pending" || !sameQuery(asked, addressQueryOf(before))) return false;
  const where =
    outcome.kind === "match" ? located.geocoded(outcome.match, now) : located.awaiting(outcome.kind);
  const next = {
    ...changedColumns(before, where),
    ...changedColumns(
      before,
      zoneFor(before.timezoneSource === "manual" ? before.timezone : null, where, before),
    ),
  };
  const [row] = await tx.update(facility).set(next).where(eq(facility.id, id)).returning();
  if (!row) throw new Error("applyGeocode: update returned no row");
  await handOnTimeZone(tx, { kind: "system" }, id, next.timezone);
  event(
    tx,
    { kind: "system" },
    "facility.updated",
    id,
    changePayload("facility", before, row, changedNames(next)),
  );
  return true;
}

// True when the facility was deleted, false when there was none. One that
// something refers to is refused (409 facility-in-use).
export async function deleteFacility(tx: Tx, actor: SignedIn, id: string): Promise<boolean> {
  let gone: { id: string; name: string } | undefined;
  try {
    [gone] = await tx
      .delete(facility)
      .where(eq(facility.id, id))
      .returning({ id: facility.id, name: facility.name });
  } catch (err) {
    if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) throw facilityInUse();
    throw err;
  }
  if (!gone) return false;
  event(tx, actor, "facility.deleted", gone.id, { name: gone.name });
  return true;
}

export const findFacility = async (db: Pick<Tx, "select">, id: string) =>
  (await db.select().from(facility).where(eq(facility.id, id)))[0];

// A LIKE pattern that matches the text given anywhere, literally.
const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

// What the list can be sorted by (src/http/sorting.ts).
const FACILITY_SORTS = {
  name: [naturally(facility.name)],
  city: [naturally(facility.city), naturally(facility.state)],
};

export async function listFacilities(
  db: Pick<Tx, "select">,
  q: Paging &
    Place & {
      archived: "false" | "true" | "any";
      q?: string | undefined;
      state?: string | undefined;
      tag?: string | undefined;
    },
) {
  const filters = and(
    q.archived === "false" ? isNull(facility.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(facility.archivedAt) : undefined,
    q.q
      ? or(
          ilike(facility.name, containing(q.q)),
          ilike(facility.addressLine1, containing(q.q)),
          ilike(facility.city, containing(q.q)),
        )
      : undefined,
    q.state ? eq(facility.state, q.state) : undefined,
    q.tag ? arrayContains(facility.tags, [q.tag]) : undefined,
  );
  const by = sorting(facility.id, FACILITY_SORTS, q);
  const rows = await db
    .select({ row: facility, key: by.key })
    .from(facility)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: rows.map((r) => r.row),
    total: await countOf(db, q, facility, filters),
    ...sortedBy(q, rows),
  };
}
