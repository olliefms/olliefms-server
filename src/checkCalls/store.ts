import { and, asc, eq, gt, or, type SQL, sql } from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type CheckCallStatus,
  checkCall,
  type DelayReason,
  driverHours,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { featureOn } from "../features/store.js";
import { lockFleet } from "../fleet/common.js";
import { type HoursInput, type HoursRow, OLDEST_MS, ownDriverIds, recordHours } from "../hos/store.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { driverUnavailable, Problem, tripState } from "../http/problems.js";
import { limitRecent } from "../http/recentLimit.js";
import { raiseNotification } from "../notifications/raise.js";
import { mayEnterHours } from "../policy/hos.js";
import { type TripRow, updateTripStop } from "../trips/store.js";

// Every write to the check_call table, and its reads. A check call is a log
// entry: written once, never changed or deleted. One with an ETA also writes
// that ETA on the stop, through the trip store (so under the trip's locks,
// with the trip's own event), before the check call itself.

export const CHECK_CALL_KIND = "check_call" as const;
const FUTURE_SLACK_MS = 15 * 60_000;
// What one caller may record on one trip: a call every minute, with room for
// an offline app's backlog. A delayed or issue call notifies the whole office.
export const CHECK_CALLS_PER_WINDOW = 10;
export const CHECK_CALL_WINDOW_SECONDS = 600;

export type CheckCallRow = typeof checkCall.$inferSelect;

export type CheckCallInput = {
  recordedAt?: Date | undefined;
  status: CheckCallStatus;
  delayReason?: DelayReason | null | undefined;
  driverId?: string | null | undefined;
  tripStopId?: string | null | undefined;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  location?: string | null | undefined;
  notes?: string | null | undefined;
  // As the stop routes take it: local time in the stop's zone, or with an offset.
  eta?: string | null | undefined;
  // The driver's hours of service left, as of recordedAt.
  hours?: Omit<HoursInput, "asOf"> | null | undefined;
  temperature?: { unit: "F" | "C"; setpoint: number | null; return: number | null } | null | undefined;
};

const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

// Records a check call on a dispatched or moving trip. may judges, on the
// locked trip row, whether the caller may write to this trip. Undefined when
// there is no such trip (or the caller may not reach it).
export async function recordCheckCall(
  tx: Tx,
  actor: SignedIn,
  tripId: string,
  input: CheckCallInput,
  may: (row: Pick<TripRow, "driverId" | "coDriverId" | "truckId">) => boolean,
  now = new Date(),
): Promise<CheckCallRow | undefined> {
  const recordedAt = input.recordedAt ?? now;
  if (recordedAt.getTime() > now.getTime() + FUTURE_SLACK_MS)
    throw badInput("recordedAt: must not be in the future");
  // Read without a lock first: a trip the caller may not reach waits for no fleet writer.
  const [seen] = await tx.select().from(trip).where(eq(trip.id, tripId));
  if (!seen || !may(seen)) return undefined;
  await limitRecent(tx, {
    key: `check_call:${actor.principalId}:${tripId}`,
    what: "check calls on a trip",
    max: CHECK_CALLS_PER_WINDOW,
    seconds: CHECK_CALL_WINDOW_SECONDS,
    made: sql`select created_at as at from ${checkCall}
      where trip_id = ${tripId} and created_by = ${actor.principalId}`,
  });
  // A call with an ETA writes the stop, so it takes the fleet lock before any
  // trip row, as every trip write does. Then a share lock: the trip keeps its
  // status and drivers until this commits.
  if (input.eta) await lockFleet(tx);
  const [row] = await tx.select().from(trip).where(eq(trip.id, tripId)).for("share");
  if (!row || !may(row)) return undefined;
  if (row.status !== "dispatched" && row.status !== "in_transit") {
    throw tripState("Check calls are recorded on a dispatched or moving trip");
  }
  const crew = [row.driverId, row.coDriverId].filter((d): d is string => d !== null);
  // A driver's own call is theirs; anyone else may name one of the trip's drivers.
  const driverId =
    actor.kind === "token" && actor.driverProfileId && crew.includes(actor.driverProfileId) && !input.driverId
      ? actor.driverProfileId
      : (input.driverId ?? null);
  if (driverId !== null && !crew.includes(driverId))
    throw badInput("driverId: not one of the trip's drivers");
  const stops = await tx
    .select({ id: tripStop.id, departure: tripStop.actualDeparture, skippedAt: tripStop.skippedAt })
    .from(tripStop)
    .where(eq(tripStop.tripId, tripId))
    .orderBy(asc(tripStop.position));
  let stopId = input.tripStopId ?? null;
  if (stopId !== null && !stops.some((s) => s.id === stopId))
    throw badInput("tripStopId: not a stop of this trip");
  stopId ??= stops.find((s) => s.departure === null && s.skippedAt === null)?.id ?? null;
  let eta: Date | null = null;
  if (input.eta) {
    if (stopId === null) throw tripState("Every stop is departed or skipped; there is no stop for an ETA");
    const after = await updateTripStop(tx, actor, tripId, stopId, { eta: input.eta }, now, may);
    eta = after?.stops.find((s) => s.id === stopId)?.eta ?? null;
  }
  // Left out while the company has hours of service off: the call itself counts.
  const told =
    input.hours && (await featureOn(tx, "hours_of_service"))
      ? await tellHours(tx, actor, input.hours, recordedAt, driverId, crew, now)
      : null;
  const onBehalfOf = actor.kind === "device" ? await rosterAt(tx, actor.truckId, recordedAt) : null;
  const t = input.temperature ?? null;
  const [created] = await tx
    .insert(checkCall)
    .values({
      tripId,
      tripStopId: stopId,
      driverId: told?.driverId ?? driverId,
      hoursId: told?.id ?? null,
      recordedAt,
      status: input.status,
      delayReason: input.delayReason ?? null,
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      location: input.location ?? null,
      notes: input.notes ?? null,
      eta,
      temperatureUnit: t ? t.unit : null,
      setpointTemperature: t?.setpoint == null ? null : t.setpoint.toFixed(1),
      returnTemperature: t?.return == null ? null : t.return.toFixed(1),
      createdBy: actor.principalId,
      onBehalfOf,
    })
    .returning();
  if (!created) throw new Error("recordCheckCall: insert returned no row");
  writeEvent(tx, {
    type: `${CHECK_CALL_KIND}.created`,
    entityKind: CHECK_CALL_KIND,
    entityId: created.id,
    actor,
    payload: {
      tripId,
      status: created.status,
      delayReason: created.delayReason,
      tripStopId: created.tripStopId,
      eta: created.eta?.toISOString() ?? null,
      ...(onBehalfOf ? { onBehalfOf, ...(onBehalfOf.length ? {} : { unattributed: true }) } : {}),
      owners: { driverIds: crew, truckId: row.truckId },
    },
  });
  // A delayed or issue call tells the office (R25), naming the event above.
  if (created.status === "delayed" || created.status === "issue") {
    raiseNotification(tx, {
      type: created.status === "delayed" ? "check_call.delayed" : "check_call.issue",
      entity: { kind: CHECK_CALL_KIND, id: created.id },
      data: {
        tripId,
        tripNumber: row.tripNumber,
        delayReason: created.delayReason,
        eta: created.eta?.toISOString() ?? null,
        location: created.location,
        notes: created.notes ? created.notes.slice(0, 200) : null,
      },
      target: { kind: "trip", owners: { driverProfileIds: crew, truckId: row.truckId }, who: "office" },
      key: `${CHECK_CALL_KIND}:${created.id}`,
    });
  }
  return created;
}

// Records the hours told with a call, as POST /v1/hos/hours does and under the
// same rule on who may: they are kept with all the others, not on the call.
async function tellHours(
  tx: Tx,
  actor: SignedIn,
  hours: Omit<HoursInput, "asOf">,
  recordedAt: Date,
  named: string | null,
  crew: string[],
  now: Date,
): Promise<HoursRow> {
  if (recordedAt.getTime() < now.getTime() - OLDEST_MS) {
    throw badInput("recordedAt: must be within the last 30 days for a call with hours");
  }
  const own = await ownDriverIds(tx, actor, recordedAt);
  const mine = crew.filter((d) => own.includes(d));
  const driverId =
    named ?? (mine.length === 1 ? mine[0] : mine.length === 0 && crew.length === 1 ? crew[0] : undefined);
  if (!driverId) throw badInput("driverId: say whose hours these are");
  if (!mayEnterHours(actor, driverId, own)) {
    throw driverUnavailable("The caller does not enter this driver's hours");
  }
  return recordHours(tx, actor, driverId, { ...hours, asOf: recordedAt }, now, "hours.");
}

export type CheckCallRecord = CheckCallRow & {
  hours: HoursRow | null;
  owners: { driverId: string | null; coDriverId: string | null; truckId: string | null };
};

const withOwners = {
  call: checkCall,
  hours: driverHours,
  driverId: trip.driverId,
  coDriverId: trip.coDriverId,
  truckId: trip.truckId,
};
const recordOf = (r: {
  call: CheckCallRow;
  hours: HoursRow | null;
  driverId: string | null;
  coDriverId: string | null;
  truckId: string | null;
}): CheckCallRecord => ({
  ...r.call,
  hours: r.hours,
  owners: { driverId: r.driverId, coDriverId: r.coDriverId, truckId: r.truckId },
});

export async function findCheckCall(
  db: Pick<Tx, "select">,
  id: string,
): Promise<CheckCallRecord | undefined> {
  const [r] = await db
    .select(withOwners)
    .from(checkCall)
    .innerJoin(trip, eq(trip.id, checkCall.tripId))
    .leftJoin(driverHours, eq(driverHours.id, checkCall.hoursId))
    .where(eq(checkCall.id, id));
  return r ? recordOf(r) : undefined;
}

export type CheckCallQuery = Paging & {
  after?: string | undefined;
  tripId?: string | undefined;
  since?: Date | undefined;
  // The caller's own trips only: as a driver, or a truck device's truck.
  owner?: { driverId: string } | { truckId: string } | "none" | undefined;
};

// Oldest first, by id (the order they were written).
export async function listCheckCalls(
  db: Pick<Tx, "select">,
  q: CheckCallQuery,
): Promise<Listed<CheckCallRecord>> {
  const owner: SQL | undefined =
    q.owner === undefined
      ? undefined
      : q.owner === "none"
        ? sql`false`
        : "driverId" in q.owner
          ? or(eq(trip.driverId, q.owner.driverId), eq(trip.coDriverId, q.owner.driverId))
          : eq(trip.truckId, q.owner.truckId);
  const filters = and(
    owner,
    q.tripId ? eq(checkCall.tripId, q.tripId) : undefined,
    q.since ? gt(checkCall.createdAt, q.since) : undefined,
  );
  const rows = await db
    .select(withOwners)
    .from(checkCall)
    .innerJoin(trip, eq(trip.id, checkCall.tripId))
    .leftJoin(driverHours, eq(driverHours.id, checkCall.hoursId))
    .where(and(filters, q.after ? gt(checkCall.id, q.after) : undefined))
    .orderBy(asc(checkCall.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: rows.map(recordOf),
    total: await countOf(db, q, sql`${checkCall} join ${trip} on ${eq(trip.id, checkCall.tripId)}`, filters),
  };
}
