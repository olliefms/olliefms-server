import { and, asc, eq, ilike, inArray, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  carrierLease,
  carrierLeaseTruck,
  device,
  driver,
  facility,
  trailer,
  trailerHitch,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { isTerminated } from "../drivers/store.js";
import { changePayload } from "../events/changes.js";
import {
  assertFleetOpen,
  defaultTerminalId,
  fleetEvent,
  fleetToday,
  lockFleet,
  terminalFor,
} from "../fleet/common.js";
import { FOREIGN_KEY_VIOLATION, pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Paging } from "../http/pagination.js";
import {
  assetInUse,
  assetUnavailable,
  driverUnavailable,
  facilityUnavailable,
  nameTaken,
  Problem,
  rosterHistoryConflict,
} from "../http/problems.js";
import { byDay, naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { type LeasedTo, leasedTo, onLease } from "../leases/on.js";
import { openTripOf } from "../trips/inUse.js";

const invalid = (detail: string) => new Problem(400, "validation", "Validation Failed", detail);

// A truck seats one driver or a team of two, and pulls at most three trailers.
export const MAX_SEATED = 2;
export const MAX_TRAILERS = 3;

// How far back a seat or hitch change may take effect, so a change entered
// late (the driver swapped trucks yesterday) credits the right drivers.
export const MAX_BACKDATE_DAYS = 7;
const MAX_BACKDATE_MS = MAX_BACKDATE_DAYS * 24 * 60 * 60 * 1000;
// A time a little ahead of the server's clock (the client's clock is fast) is
// taken as now.
const CLOCK_SKEW_MS = 60 * 1000;

// Every write to trucks, trailers, truck seats and trailer hitches. Each runs
// in its caller's transaction, takes the fleet lock first (src/fleet/common.ts),
// and queues its events, which are written at commit (src/events/journal.ts).

export type TruckRow = typeof truck.$inferSelect;
export type TrailerRow = typeof trailer.$inferSelect;

// A truck with who is seated in it and what is hooked to it now.
export type TruckWithCrew = TruckRow & {
  driverIds: string[];
  trailerIds: string[];
  // The carrier it is leased to today, if any (src/leases/on.ts).
  leasedTo?: LeasedTo | null;
};
// A trailer with the truck it is hooked to now, if any, and while it is not
// hooked, when and where it was last dropped.
export type DroppedFacility = { id: string; name: string; city: string; state: string };
export type TrailerWithTruck = TrailerRow & {
  truckId: string | null;
  droppedAt: Date | null;
  droppedFacilityId: string | null;
  droppedFacility: DroppedFacility | null;
};

type Kind = "truck" | "trailer";
type AssetTable = typeof truck | typeof trailer;
const tableOf = (kind: Kind): AssetTable => (kind === "truck" ? truck : trailer);

// Columns any caller of assets:write may set; terminalId, outOfService and
// archived have rules of their own.
const COMMON = [
  "unitNumber",
  "year",
  "make",
  "vin",
  "plate",
  "plateState",
  "notes",
  "inspectionDueOn",
  "registrationExpiresOn",
] as const;
const TRUCK_ONLY = [
  "model",
  "ownership",
  "ownerName",
  "iftaCoverage",
  "axles",
  "registeredWeightLbs",
  "sleeperBerth",
] as const;
const TRAILER_ONLY = ["type", "lengthFeet", "ownership", "ownerName", "needsReview"] as const;

export type AssetInput = {
  unitNumber: string;
  terminalId?: string | null | undefined;
  fleetId?: string | null | undefined;
  year?: number | null | undefined;
  make?: string | null | undefined;
  vin?: string | null | undefined;
  plate?: string | null | undefined;
  plateState?: string | null | undefined;
  notes?: string | null | undefined;
  inspectionDueOn?: string | null | undefined;
  registrationExpiresOn?: string | null | undefined;
  // true: out of service from now, with the reason if given; false: in service.
  outOfService?: boolean | undefined;
  outOfServiceReason?: string | null | undefined;
};
export type TruckInput = AssetInput & {
  model?: string | null | undefined;
  ownership?: string | undefined;
  ownerName?: string | null | undefined;
  iftaCoverage?: string | undefined;
  axles?: number | null | undefined;
  registeredWeightLbs?: number | null | undefined;
  sleeperBerth?: boolean | null | undefined;
};
export type TrailerInput = AssetInput & {
  type: string;
  lengthFeet?: number | null | undefined;
  ownership?: string | undefined;
  ownerName?: string | null | undefined;
  // A driver added it (ME3): false once the office has checked it.
  needsReview?: boolean | undefined;
};
type Patch<T> = { [K in keyof T]?: T[K] | undefined } & { archived?: boolean | undefined };
export type TruckPatch = Patch<TruckInput>;
export type TrailerPatch = Patch<TrailerInput>;

const label = (kind: Kind) => (kind === "truck" ? "truck" : "trailer");

const unitTaken = (kind: Kind) =>
  nameTaken(
    kind === "truck"
      ? "Another active truck has this unit number"
      : "Another active trailer of the same owner has this unit number",
  );

// Whose trailers a unit number is unique among (issue #88): the fleet's own
// share one key; another owner's are keyed by owner name, case ignored, so
// the fleet's trailer 1234 and Landstar's trailer 1234 are two trailers. Kept
// in step with the trailer_unit_number_active index (src/db/schema/asset.ts).
export const trailerOwnerKey = (
  ownership: string | null | undefined,
  ownerName: string | null | undefined,
) => ((ownership ?? "fleet") === "fleet" ? "" : (ownerName ?? "").toLowerCase());
export const trailerOwnerKeySql = sql<string>`(case when ${trailer.ownership} = 'fleet' then '' else lower(coalesce(${trailer.ownerName}, '')) end)`;

async function guardUnit<T>(kind: Kind, write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === `${kind}_unit_number_active`) throw unitTaken(kind);
    throw err;
  }
}

// Checked before the write so the transaction is not spoiled; the partial
// unique index still decides a race. Only active records hold their number.
// A trailer's number is free when no active trailer of the same owner holds it.
async function assertUnitFree(tx: Tx, kind: Kind, unitNumber: string, except?: string, ownerKey?: string) {
  const t = tableOf(kind);
  const [clash] = await tx
    .select({ id: t.id })
    .from(t)
    .where(
      and(
        eq(sql`lower(${t.unitNumber})`, unitNumber.toLowerCase()),
        isNull(t.archivedAt),
        except ? ne(t.id, except) : undefined,
        kind === "trailer" ? eq(trailerOwnerKeySql, ownerKey ?? "") : undefined,
      ),
    )
    .limit(1);
  if (clash) throw unitTaken(kind);
}

function plainValues(kind: Kind, input: TruckInput | TrailerInput) {
  const keys = [...COMMON, ...(kind === "truck" ? TRUCK_ONLY : TRAILER_ONLY)];
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const value = (input as Record<string, unknown>)[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function createAsset(
  tx: Tx,
  actor: SignedIn,
  kind: Kind,
  input: TruckInput | TrailerInput,
  now: Date,
): Promise<TruckRow | TrailerRow> {
  await lockFleet(tx);
  const trailerIn = input as TrailerInput;
  await assertUnitFree(
    tx,
    kind,
    input.unitNumber,
    undefined,
    kind === "trailer" ? trailerOwnerKey(trailerIn.ownership, trailerIn.ownerName) : undefined,
  );
  const terminalId =
    input.terminalId === undefined
      ? await defaultTerminalId(tx)
      : await terminalFor(tx, input.terminalId, true);
  if (input.fleetId) await assertFleetOpen(tx, input.fleetId);
  const outOfService = input.outOfService === true;
  if (!outOfService && input.outOfServiceReason) {
    throw invalid("outOfServiceReason needs outOfService: true");
  }
  const t = tableOf(kind);
  const [row] = (await guardUnit(
    kind,
    tx
      .insert(t)
      .values({
        ...plainValues(kind, input),
        unitNumber: input.unitNumber,
        terminalId,
        fleetId: input.fleetId ?? null,
        outOfServiceAt: outOfService ? now : null,
        outOfServiceReason: outOfService ? (input.outOfServiceReason ?? null) : null,
        createdBy: actor.principalId,
      } as typeof truck.$inferInsert & typeof trailer.$inferInsert)
      .returning(),
  )) as (TruckRow | TrailerRow)[];
  if (!row) throw new Error(`create ${kind}: insert returned no row`);
  fleetEvent(tx, actor, kind, "created", row.id, { unitNumber: row.unitNumber });
  return row;
}

async function updateAsset(
  tx: Tx,
  actor: SignedIn,
  kind: Kind,
  id: string,
  patch: TruckPatch | TrailerPatch,
  now: Date,
): Promise<TruckRow | TrailerRow | undefined> {
  await lockFleet(tx);
  const t = tableOf(kind);
  const [before] = (await tx.select().from(t).where(eq(t.id, id)).for("update")) as (TruckRow | TrailerRow)[];
  if (!before) return undefined;
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(plainValues(kind, patch as TruckInput | TrailerInput))) {
    if (value !== (before as Record<string, unknown>)[key]) next[key] = value;
  }
  const archived = patch.archived ?? before.archivedAt !== null;
  const restoring = !archived && before.archivedAt !== null;
  if (archived !== (before.archivedAt !== null)) {
    if (archived) await assertIdle(tx, kind, id);
    next.archivedAt = archived ? now : null;
  }
  const terminalId = patch.terminalId === undefined ? before.terminalId : patch.terminalId;
  const moving = terminalId !== before.terminalId;
  if (terminalId !== null && (moving || restoring)) await terminalFor(tx, terminalId, true);
  if (moving) next.terminalId = terminalId;
  const fleetId = patch.fleetId === undefined ? before.fleetId : patch.fleetId;
  if (fleetId !== null && (fleetId !== before.fleetId || restoring)) await assertFleetOpen(tx, fleetId);
  if (fleetId !== before.fleetId) next.fleetId = fleetId;

  const wasOut = before.outOfServiceAt !== null;
  const out = patch.outOfService ?? wasOut;
  if (out !== wasOut) {
    next.outOfServiceAt = out ? now : null;
    if (!out) next.outOfServiceReason = null;
  }
  if (patch.outOfServiceReason !== undefined) {
    if (!out && patch.outOfServiceReason !== null) {
      throw invalid(`An in-service ${label(kind)} has no out-of-service reason`);
    }
    if (patch.outOfServiceReason !== before.outOfServiceReason)
      next.outOfServiceReason = patch.outOfServiceReason;
  }
  if (out && !wasOut && patch.outOfServiceReason === undefined && before.outOfServiceReason !== null) {
    next.outOfServiceReason = null;
  }
  const changed = Object.keys(next)
    .map((key) => (key === "archivedAt" ? "archived" : key === "outOfServiceAt" ? "outOfService" : key))
    .filter((key, i, all) => all.indexOf(key) === i);
  if (!changed.length) return before;
  // The number is checked again when it, or (for a trailer) its owner, changes,
  // and when the record comes back from the archive.
  const ownerChanged = kind === "trailer" && ("ownership" in next || "ownerName" in next);
  if (!archived && (next.unitNumber !== undefined || restoring || ownerChanged)) {
    const merged = { ...before, ...next } as TrailerRow;
    await assertUnitFree(
      tx,
      kind,
      merged.unitNumber,
      id,
      kind === "trailer" ? trailerOwnerKey(merged.ownership, merged.ownerName) : undefined,
    );
  }
  const [row] = (await guardUnit(kind, tx.update(t).set(next).where(eq(t.id, id)).returning())) as (
    | TruckRow
    | TrailerRow
  )[];
  if (!row) throw new Error(`update ${kind}: update returned no row`);
  fleetEvent(tx, actor, kind, "updated", row.id, changePayload(kind, before, row, changed));
  return row;
}

// A truck with a driver seated, a trailer hooked or an unrevoked device, a
// trailer hooked to a truck, or either named on a trip not completed or
// cancelled (src/trips/inUse.ts), is in use and is not archived. The caller holds
// the truck's row FOR UPDATE, so no device can be enrolled for it meanwhile
// (src/core/auth/devices.ts).
async function assertIdle(tx: Tx, kind: Kind, id: string) {
  const onTrip = await openTripOf(tx, kind === "truck" ? { truckId: id } : { trailerId: id });
  if (onTrip)
    throw assetInUse(`The ${label(kind)} is on trip ${onTrip}, which is not completed or cancelled`);
  if (kind === "truck") {
    const crew = await crewOf(tx, [id]);
    const { driverIds, trailerIds } = crew.get(id) ?? { driverIds: [], trailerIds: [] };
    if (driverIds.length || trailerIds.length) {
      throw assetInUse(
        "The truck has drivers seated or trailers hooked; clear its roster and trailers first",
      );
    }
    const [live] = await tx
      .select({ id: device.id })
      .from(device)
      .where(and(eq(device.truckId, id), isNull(device.revokedAt)))
      .limit(1);
    if (live) throw assetInUse("The truck has devices that are not revoked; revoke them first");
    return;
  }
  if ((await hookedTo(tx, [id])).get(id)) {
    throw assetInUse("The trailer is hooked to a truck; drop it first");
  }
}

async function deleteAsset(tx: Tx, actor: SignedIn, kind: Kind, id: string): Promise<boolean> {
  await lockFleet(tx);
  const t = tableOf(kind);
  let gone: { id: string; unitNumber: string } | undefined;
  try {
    [gone] = await tx.delete(t).where(eq(t.id, id)).returning({ id: t.id, unitNumber: t.unitNumber });
  } catch (err) {
    if (pgErrorOf(err).code === FOREIGN_KEY_VIOLATION) {
      const deviceNote = kind === "truck" ? ", a device, a lease to a carrier" : "";
      throw assetInUse(
        `The ${label(kind)} has history (a seat, a hitch${deviceNote}, an inspection report or a trip); archive it instead`,
      );
    }
    throw err;
  }
  if (!gone) return false;
  fleetEvent(tx, actor, kind, "deleted", gone.id, { unitNumber: gone.unitNumber });
  return true;
}

// Who is seated in each truck and what is hooked to it now. Trailers come
// front to back.
export async function crewOf(db: Pick<Tx, "select">, truckIds: string[]) {
  const out = new Map<string, { driverIds: string[]; trailerIds: string[] }>();
  if (!truckIds.length) return out;
  for (const id of truckIds) out.set(id, { driverIds: [], trailerIds: [] });
  const seats = await db
    .select({ truckId: truckSeat.truckId, driverId: truckSeat.driverId })
    .from(truckSeat)
    .where(and(inArray(truckSeat.truckId, truckIds), isNull(truckSeat.unseatedAt)))
    .orderBy(asc(truckSeat.seatedAt), asc(truckSeat.driverId));
  for (const s of seats) out.get(s.truckId)?.driverIds.push(s.driverId);
  const hitches = await db
    .select({ truckId: trailerHitch.truckId, trailerId: trailerHitch.trailerId })
    .from(trailerHitch)
    .where(and(inArray(trailerHitch.truckId, truckIds), isNull(trailerHitch.droppedAt)))
    .orderBy(asc(trailerHitch.position));
  for (const h of hitches) out.get(h.truckId)?.trailerIds.push(h.trailerId);
  return out;
}

async function hookedTo(db: Pick<Tx, "select">, trailerIds: string[]) {
  const out = new Map<string, string>();
  if (!trailerIds.length) return out;
  const rows = await db
    .select({ trailerId: trailerHitch.trailerId, truckId: trailerHitch.truckId })
    .from(trailerHitch)
    .where(and(inArray(trailerHitch.trailerId, trailerIds), isNull(trailerHitch.droppedAt)));
  for (const r of rows) out.set(r.trailerId, r.truckId);
  return out;
}

const withCrew = async (db: Pick<Tx, "select">, rows: TruckRow[]): Promise<TruckWithCrew[]> => {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const crew = await crewOf(db, ids);
  const leases = await leasedTo(db, ids, await fleetToday(db, new Date()));
  return rows.map((r) => ({
    ...r,
    ...(crew.get(r.id) ?? { driverIds: [], trailerIds: [] }),
    leasedTo: leases.get(r.id) ?? null,
  }));
};

// Each trailer's latest hitch, current or ended. A backdated change never
// starts before a trailer's last recorded change, so the latest hooked is the
// latest of all.
async function lastHitchOf(db: Pick<Tx, "select">, trailerIds: string[]) {
  const out = new Map<
    string,
    { hitch: typeof trailerHitch.$inferSelect; facility: DroppedFacility | null }
  >();
  if (!trailerIds.length) return out;
  const rows = await db
    .select({
      hitch: trailerHitch,
      facility: { id: facility.id, name: facility.name, city: facility.city, state: facility.state },
    })
    .from(trailerHitch)
    .leftJoin(facility, eq(facility.id, trailerHitch.droppedFacilityId))
    .where(
      and(
        inArray(trailerHitch.trailerId, trailerIds),
        sql`${trailerHitch.id} = (select h.id from trailer_hitch h where h.trailer_id = "trailer_hitch"."trailer_id"
          order by h.hooked_at desc, h.id desc limit 1)`,
      ),
    );
  for (const r of rows) out.set(r.hitch.trailerId, r);
  return out;
}

const withTruck = async (db: Pick<Tx, "select">, rows: TrailerRow[]): Promise<TrailerWithTruck[]> => {
  const last = await lastHitchOf(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((r) => {
    const { hitch: h, facility: yard = null } = last.get(r.id) ?? {};
    const hooked = h !== undefined && h.droppedAt === null;
    return {
      ...r,
      truckId: hooked ? h.truckId : null,
      droppedAt: !hooked && h ? h.droppedAt : null,
      droppedFacilityId: !hooked && h ? h.droppedFacilityId : null,
      droppedFacility: hooked ? null : yard,
    };
  });
};

const one = async <T>(rows: Promise<T[]>) => (await rows)[0];

export const createTruck = async (tx: Tx, actor: SignedIn, input: TruckInput, now = new Date()) =>
  (await withCrew(tx, [(await createAsset(tx, actor, "truck", input, now)) as TruckRow]))[0] as TruckWithCrew;

export async function updateTruck(tx: Tx, actor: SignedIn, id: string, patch: TruckPatch, now = new Date()) {
  const row = (await updateAsset(tx, actor, "truck", id, patch, now)) as TruckRow | undefined;
  return row ? one(withCrew(tx, [row])) : undefined;
}

export const deleteTruck = (tx: Tx, actor: SignedIn, id: string) => deleteAsset(tx, actor, "truck", id);

export const createTrailer = async (tx: Tx, actor: SignedIn, input: TrailerInput, now = new Date()) =>
  (
    await withTruck(tx, [(await createAsset(tx, actor, "trailer", input, now)) as TrailerRow])
  )[0] as TrailerWithTruck;

export async function updateTrailer(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: TrailerPatch,
  now = new Date(),
) {
  const row = (await updateAsset(tx, actor, "trailer", id, patch, now)) as TrailerRow | undefined;
  return row ? one(withTruck(tx, [row])) : undefined;
}

export const deleteTrailer = (tx: Tx, actor: SignedIn, id: string) => deleteAsset(tx, actor, "trailer", id);

export async function findTruck(db: Pick<Tx, "select">, id: string) {
  const [row] = await db.select().from(truck).where(eq(truck.id, id));
  return row ? one(withCrew(db, [row])) : undefined;
}

export async function findTrailer(db: Pick<Tx, "select">, id: string) {
  const [row] = await db.select().from(trailer).where(eq(trailer.id, id));
  return row ? one(withTruck(db, [row])) : undefined;
}

// A LIKE pattern that matches the text given anywhere, literally.
const containing = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

export type AssetListQuery = Paging &
  Place & {
    archived: "false" | "true" | "any";
    q?: string | undefined;
    terminalId?: string | undefined;
    fleetId?: string | undefined;
    outOfService?: boolean | undefined;
    // Inspection due or registration running out on or before this date.
    complianceDueBy?: string | undefined;
  };

function assetFilter(t: AssetTable, q: AssetListQuery) {
  return and(
    q.archived === "false" ? isNull(t.archivedAt) : undefined,
    q.archived === "true" ? isNotNull(t.archivedAt) : undefined,
    q.q
      ? or(
          ilike(t.unitNumber, containing(q.q)),
          ilike(t.vin, containing(q.q)),
          ilike(t.plate, containing(q.q)),
        )
      : undefined,
    q.terminalId ? eq(t.terminalId, q.terminalId) : undefined,
    q.fleetId ? eq(t.fleetId, q.fleetId) : undefined,
    q.outOfService === true ? isNotNull(t.outOfServiceAt) : undefined,
    q.outOfService === false ? isNull(t.outOfServiceAt) : undefined,
    q.complianceDueBy
      ? or(lte(t.inspectionDueOn, q.complianceDueBy), lte(t.registrationExpiresOn, q.complianceDueBy))
      : undefined,
  );
}

// What the list can be sorted by (src/http/sorting.ts).
const TRUCK_SORTS = {
  unitNumber: [naturally(truck.unitNumber)],
  inspectionDueOn: [byDay(truck.inspectionDueOn)],
  registrationExpiresOn: [byDay(truck.registrationExpiresOn)],
};

export async function listTrucks(
  db: Pick<Tx, "select">,
  q: AssetListQuery & { ownership?: string | undefined; carrierId?: string | undefined },
) {
  const filters = and(
    assetFilter(truck, q),
    q.ownership ? eq(truck.ownership, q.ownership) : undefined,
    q.carrierId
      ? inArray(
          truck.id,
          db
            .select({ id: carrierLeaseTruck.truckId })
            .from(carrierLeaseTruck)
            .innerJoin(carrierLease, eq(carrierLease.id, carrierLeaseTruck.leaseId))
            .where(and(eq(carrierLease.carrierId, q.carrierId), onLease(await fleetToday(db, new Date())))),
        )
      : undefined,
  );
  const by = sorting(truck.id, TRUCK_SORTS, q);
  const rows = await db
    .select({ row: truck, key: by.key })
    .from(truck)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await withCrew(
      db,
      rows.map((r) => r.row),
    ),
    total: await countOf(db, q, truck, filters),
    ...sortedBy(q, rows),
  };
}

// What the list can be sorted by (src/http/sorting.ts).
const TRAILER_SORTS = {
  unitNumber: [naturally(trailer.unitNumber)],
  inspectionDueOn: [byDay(trailer.inspectionDueOn)],
  registrationExpiresOn: [byDay(trailer.registrationExpiresOn)],
};

export async function listTrailers(
  db: Pick<Tx, "select">,
  q: AssetListQuery & { type?: string | undefined; droppedFacilityId?: string | undefined },
) {
  // Spelled out with table names, as drizzle leaves subquery columns unqualified.
  const droppedAt = sql`(select h.dropped_facility_id from trailer_hitch h where h.trailer_id = trailer.id
    order by h.hooked_at desc, h.id desc limit 1)`;
  const filters = and(
    assetFilter(trailer, q),
    q.type ? eq(trailer.type, q.type) : undefined,
    q.droppedFacilityId ? sql`${droppedAt} = ${q.droppedFacilityId}` : undefined,
  );
  const by = sorting(trailer.id, TRAILER_SORTS, q);
  const rows = await db
    .select({ row: trailer, key: by.key })
    .from(trailer)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await withTruck(
      db,
      rows.map((r) => r.row),
    ),
    total: await countOf(db, q, trailer, filters),
    ...sortedBy(q, rows),
  };
}

// The truck, locked for update, or undefined when there is none.
async function lockTruck(tx: Tx, id: string) {
  const [row] = await tx.select().from(truck).where(eq(truck.id, id)).for("update");
  return row;
}

// The payload of a truck roster event: who was seated (or what was hooked)
// before and after. The view's value is the id list itself, so no row is read.
const rosterChange = (name: "driverIds" | "trailerIds", was: string[], now: string[]) => ({
  changed: [name],
  before: { [name]: was },
  after: { [name]: now },
});

// When a seat or hitch change takes effect: now, or a time given up to
// MAX_BACKDATE_DAYS back. A time in the future is refused, but one a little
// ahead (a fast client clock) is taken as now.
export function effectiveTime(given: Date | undefined, now: Date): Date {
  if (given === undefined) return now;
  if (given.getTime() > now.getTime() + CLOCK_SKEW_MS) throw invalid("effectiveAt cannot be in the future");
  if (given.getTime() < now.getTime() - MAX_BACKDATE_MS) {
    throw invalid(`effectiveAt can be at most ${MAX_BACKDATE_DAYS} days back`);
  }
  return given.getTime() > now.getTime() ? now : given;
}

// The latest moment any of these seats or hitches started or ended.
const lastChange = (rows: { start: Date; end: Date | null }[]) =>
  rows.reduce<Date | null>((latest, r) => {
    const t = r.end && r.end > r.start ? r.end : r.start;
    return latest === null || t > latest ? t : latest;
  }, null);

// A change backdated to `at` may not reach before a change already recorded:
// that would rewrite history around it (a driver in two trucks at once).
function assertAfterHistory(at: Date, latest: Date | null, what: string) {
  if (latest !== null && at < latest) {
    throw rosterHistoryConflict(
      `effectiveAt is before the last recorded change to ${what} (${latest.toISOString()})`,
    );
  }
}

export type CrewOptions = {
  // When the change took effect; now when left out (see effectiveTime).
  effectiveAt?: Date | undefined;
};

// Sets who is seated in a truck: one driver, a team of two, or nobody. A
// driver seated in another truck moves to this one. A seat that does not
// change is left as it is, so its seatedAt keeps its first moment. undefined
// when there is no such truck.
export async function setRoster(
  tx: Tx,
  actor: SignedIn,
  truckId: string,
  driverIds: string[],
  options: CrewOptions = {},
  now = new Date(),
): Promise<TruckWithCrew | undefined> {
  const at = effectiveTime(options.effectiveAt, now);
  await lockFleet(tx);
  const row = await lockTruck(tx, truckId);
  if (!row) return undefined;
  const wanted = [...new Set(driverIds)];
  if (wanted.length > MAX_SEATED) throw invalid(`A truck seats at most ${MAX_SEATED} drivers`);
  if (wanted.length && row.archivedAt !== null) {
    throw assetUnavailable("The truck is archived; restore it first");
  }
  if (wanted.length) {
    const found = await tx
      .select({ id: driver.id, archivedAt: driver.archivedAt, terminatedOn: driver.terminatedOn })
      .from(driver)
      .where(inArray(driver.id, wanted))
      .for("update");
    const fleetDate = found.some((d) => d.terminatedOn !== null) ? await fleetToday(tx, at) : "";
    for (const id of wanted) {
      const d = found.find((f) => f.id === id);
      if (!d) throw driverUnavailable(`No driver has the id ${id}`);
      if (d.archivedAt !== null) throw driverUnavailable(`The driver ${id} is archived; restore them first`);
      if (isTerminated(d.terminatedOn, fleetDate)) {
        throw driverUnavailable(`The driver ${id} was terminated on ${d.terminatedOn}`);
      }
    }
  }
  const touched = wanted.length
    ? or(eq(truckSeat.truckId, truckId), inArray(truckSeat.driverId, wanted))
    : eq(truckSeat.truckId, truckId);
  const seated = await tx
    .select()
    .from(truckSeat)
    .where(and(isNull(truckSeat.unseatedAt), touched));
  const ending = seated.filter((s) => !(s.truckId === truckId && wanted.includes(s.driverId)));
  const staying = new Set(
    seated.filter((s) => s.truckId === truckId && wanted.includes(s.driverId)).map((s) => s.driverId),
  );
  const adding = wanted.filter((id) => !staying.has(id));
  if (!ending.length && !adding.length) return one(withCrew(tx, [row]));
  if (at < now) {
    const history = await tx
      .select({ start: truckSeat.seatedAt, end: truckSeat.unseatedAt })
      .from(truckSeat)
      .where(touched);
    assertAfterHistory(at, lastChange(history), "this truck's roster or a driver named");
  }
  // Each truck whose roster changes, this one first, then the trucks drivers leave.
  const others = [...new Set(ending.map((s) => s.truckId).filter((id) => id !== truckId))].sort();
  const was = await crewOf(tx, [truckId, ...others]);
  if (ending.length) {
    await tx
      .update(truckSeat)
      .set({ unseatedAt: at, unseatedBy: actor.principalId })
      .where(
        inArray(
          truckSeat.id,
          ending.map((s) => s.id),
        ),
      );
  }
  if (adding.length) {
    await tx
      .insert(truckSeat)
      .values(adding.map((driverId) => ({ truckId, driverId, seatedAt: at, seatedBy: actor.principalId })));
  }
  const crew = await crewOf(tx, [truckId, ...others]);
  for (const id of [truckId, ...others]) {
    const current = crew.get(id)?.driverIds ?? [];
    fleetEvent(tx, actor, "truck", "updated", id, {
      ...rosterChange("driverIds", was.get(id)?.driverIds ?? [], current),
      driverIds: current,
      ...(at < now ? { effectiveAt: at.toISOString() } : {}),
    });
  }
  return { ...row, ...(crew.get(truckId) ?? { driverIds: [], trailerIds: [] }) };
}

export type TrailerOptions = CrewOptions & {
  // Where the trailers this change drops (left out, not moved to another
  // truck) were left: an active facility.
  dropFacilityId?: string | undefined;
};

// Sets the trailers hooked to a truck, front to back. A trailer hooked to
// another truck moves to this one. A trailer that stays in the same place
// keeps its hitch; one that changes place gets a new one. undefined when there
// is no such truck.
export async function setTrailers(
  tx: Tx,
  actor: SignedIn,
  truckId: string,
  trailerIds: string[],
  options: TrailerOptions = {},
  now = new Date(),
): Promise<TruckWithCrew | undefined> {
  const at = effectiveTime(options.effectiveAt, now);
  await lockFleet(tx);
  const row = await lockTruck(tx, truckId);
  if (!row) return undefined;
  const wanted = [...new Set(trailerIds)];
  if (wanted.length > MAX_TRAILERS) throw invalid(`A truck pulls at most ${MAX_TRAILERS} trailers`);
  if (wanted.length && row.archivedAt !== null) {
    throw assetUnavailable("The truck is archived; restore it first");
  }
  if (wanted.length) {
    const found = await tx
      .select({ id: trailer.id, archivedAt: trailer.archivedAt })
      .from(trailer)
      .where(inArray(trailer.id, wanted))
      .for("update");
    for (const id of wanted) {
      const t = found.find((f) => f.id === id);
      if (!t) throw assetUnavailable(`No trailer has the id ${id}`);
      if (t.archivedAt !== null) throw assetUnavailable(`The trailer ${id} is archived; restore it first`);
    }
  }
  if (options.dropFacilityId !== undefined) {
    const [place] = await tx
      .select({ archivedAt: facility.archivedAt })
      .from(facility)
      .where(eq(facility.id, options.dropFacilityId))
      .for("share");
    if (!place) throw facilityUnavailable("No facility has this id");
    if (place.archivedAt !== null) throw facilityUnavailable("The facility is archived; restore it first");
  }
  const touched = wanted.length
    ? or(eq(trailerHitch.truckId, truckId), inArray(trailerHitch.trailerId, wanted))
    : eq(trailerHitch.truckId, truckId);
  const hooked = await tx
    .select()
    .from(trailerHitch)
    .where(and(isNull(trailerHitch.droppedAt), touched));
  const keeps = (h: (typeof hooked)[number]) =>
    h.truckId === truckId && wanted.indexOf(h.trailerId) === h.position;
  const ending = hooked.filter((h) => !keeps(h));
  const kept = new Set(hooked.filter(keeps).map((h) => h.trailerId));
  const adding = wanted
    .map((trailerId, position) => ({ trailerId, position }))
    .filter((a) => !kept.has(a.trailerId));
  if (!ending.length && !adding.length) return one(withCrew(tx, [row]));
  if (at < now) {
    const history = await tx
      .select({ start: trailerHitch.hookedAt, end: trailerHitch.droppedAt })
      .from(trailerHitch)
      .where(touched);
    assertAfterHistory(at, lastChange(history), "this truck's trailers or a trailer named");
  }
  const others = [...new Set(ending.map((h) => h.truckId).filter((id) => id !== truckId))].sort();
  const was = await crewOf(tx, [truckId, ...others]);
  // Dropped: left out of this truck's list, not moved to another place on it
  // or to another truck.
  const dropped = ending.filter((h) => h.truckId === truckId && !wanted.includes(h.trailerId));
  const moved = ending.filter((h) => !dropped.includes(h));
  const end = async (hitches: typeof ending, droppedFacilityId: string | null) => {
    if (!hitches.length) return;
    await tx
      .update(trailerHitch)
      .set({ droppedAt: at, droppedBy: actor.principalId, droppedFacilityId })
      .where(
        inArray(
          trailerHitch.id,
          hitches.map((h) => h.id),
        ),
      );
  };
  await end(dropped, options.dropFacilityId ?? null);
  await end(moved, null);
  if (adding.length) {
    await tx.insert(trailerHitch).values(
      adding.map((a) => ({
        truckId,
        trailerId: a.trailerId,
        position: a.position,
        hookedAt: at,
        hookedBy: actor.principalId,
      })),
    );
  }
  const crew = await crewOf(tx, [truckId, ...others]);
  for (const id of [truckId, ...others]) {
    const current = crew.get(id)?.trailerIds ?? [];
    fleetEvent(tx, actor, "truck", "updated", id, {
      ...rosterChange("trailerIds", was.get(id)?.trailerIds ?? [], current),
      trailerIds: current,
      ...(at < now ? { effectiveAt: at.toISOString() } : {}),
      ...(id === truckId && dropped.length && options.dropFacilityId
        ? { droppedFacilityId: options.dropFacilityId }
        : {}),
    });
  }
  return { ...row, ...(crew.get(truckId) ?? { driverIds: [], trailerIds: [] }) };
}

// Who was seated in a truck at a moment: the drivers a device's action is
// credited to (R22 to R24).
export async function rosterAt(db: Pick<Tx, "select">, truckId: string, at: Date): Promise<string[]> {
  const rows = await db
    .select({ driverId: truckSeat.driverId })
    .from(truckSeat)
    .where(
      and(
        eq(truckSeat.truckId, truckId),
        sql`${truckSeat.seatedAt} <= ${at.toISOString()}`,
        or(isNull(truckSeat.unseatedAt), sql`${truckSeat.unseatedAt} > ${at.toISOString()}`),
      ),
    )
    .orderBy(asc(truckSeat.seatedAt), asc(truckSeat.driverId));
  return rows.map((r) => r.driverId);
}

// The drivers seated in a truck now, by name, in rosterAt's order: what its
// tablet shows.
export async function seatedNow(db: Pick<Tx, "select">, truckId: string) {
  return db
    .select({ driverProfileId: driver.id, name: driver.name })
    .from(truckSeat)
    .innerJoin(driver, eq(driver.id, truckSeat.driverId))
    .where(and(eq(truckSeat.truckId, truckId), isNull(truckSeat.unseatedAt)))
    .orderBy(asc(truckSeat.seatedAt), asc(truckSeat.driverId));
}

// A truck as its tablet names it. A device's truck always exists.
export async function truckLabel(db: Pick<Tx, "select">, truckId: string) {
  const [row] = await db
    .select({ id: truck.id, unitNumber: truck.unitNumber })
    .from(truck)
    .where(eq(truck.id, truckId));
  if (!row) throw new Error("the truck is missing");
  return row;
}
