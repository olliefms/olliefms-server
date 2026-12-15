import { and, asc, eq, gt, ne, or, type SQL, sql } from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { type CheckCallStatus, checkCall, type DelayReason, trip, tripStop } from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { lockFleet } from "../fleet/common.js";
import { Problem, tooManyRequests, tripState } from "../http/problems.js";
import { raiseNotification } from "../notifications/raise.js";
import { type TripRow, updateTripStop } from "../trips/store.js";

// Every write to the check_call table, and its reads. A check call is a log
// entry: written once, never changed or deleted. One with an ETA also writes
// that ETA on the stop, through the trip store (so under the trip's locks,
// with the trip's own event), before the check call itself.

export const CHECK_CALL_KIND = "check_call" as const;
const FUTURE_SLACK_MS = 15 * 60_000;

// How often one caller may record (R26). Each call with an ETA holds the fleet
// lock until commit, and a delayed or issue call wakes the office, so a caller
// in a loop would otherwise stall every fleet write and bury real alerts.
export const CHECK_CALL_LIMITS = {
  sameReport: { calls: 1, seconds: 60 },
  perPrincipalPerTrip: { calls: 3, seconds: 60 },
  perPrincipal: { calls: 30, seconds: 60 },
  perTrip: { calls: 6, seconds: 600 },
  // One office alert of each kind per trip in this window; later calls are
  // still recorded and still write their event.
  alertCoalesceSeconds: 900,
} as const;

// Held, as a try lock, by the caller's own check call until commit: a second
// one from the same principal while the first is open is refused, not queued.
const CHECK_CALL_CALLER_LOCK = 0x63636c6c;

const recentCount = async (tx: Tx, where: SQL | undefined, seconds: number) => {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(checkCall)
    .where(and(where, sql`${checkCall.createdAt} > now() - make_interval(secs => ${seconds})`));
  return r?.n ?? 0;
};

async function claimCaller(tx: Tx, actor: SignedIn, tripId: string, status: CheckCallStatus): Promise<void> {
  const held = await tx.execute<{ ok: boolean }>(
    sql`select pg_try_advisory_xact_lock(${CHECK_CALL_CALLER_LOCK}::int, hashtext(${actor.principalId})) as ok`,
  );
  if (!held.rows[0]?.ok)
    throw tooManyRequests("Another check call from this caller is still being recorded", 1);
  const { sameReport: same, perPrincipalPerTrip: one, perPrincipal: all } = CHECK_CALL_LIMITS;
  const mine = eq(checkCall.createdBy, actor.principalId);
  const onTrip = and(mine, eq(checkCall.tripId, tripId));
  if ((await recentCount(tx, and(onTrip, eq(checkCall.status, status)), same.seconds)) >= same.calls)
    throw tooManyRequests(
      "The same report on this trip was recorded moments ago; try again shortly",
      same.seconds,
    );
  if ((await recentCount(tx, onTrip, one.seconds)) >= one.calls)
    throw tooManyRequests(
      "Too many check calls on this trip from this caller; try again shortly",
      one.seconds,
    );
  if ((await recentCount(tx, mine, all.seconds)) >= all.calls)
    throw tooManyRequests("Too many check calls from this caller; try again shortly", all.seconds);
}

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
  // The caller's own limits come before the fleet lock, so a refused call
  // never holds it.
  await claimCaller(tx, actor, tripId, input.status);
  // A call with an ETA writes the stop, so it takes the fleet lock before any
  // trip row, as every trip write does. Then a share lock: the trip keeps its
  // status and drivers until this commits.
  if (input.eta) await lockFleet(tx);
  const [row] = await tx.select().from(trip).where(eq(trip.id, tripId)).for("share");
  if (!row || !may(row)) return undefined;
  if (row.status !== "dispatched" && row.status !== "in_transit") {
    throw tripState("Check calls are recorded on a dispatched or moving trip");
  }
  const { perTrip } = CHECK_CALL_LIMITS;
  if ((await recentCount(tx, eq(checkCall.tripId, tripId), perTrip.seconds)) >= perTrip.calls)
    throw tooManyRequests("Too many check calls on this trip; try again later", perTrip.seconds);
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
  const onBehalfOf = actor.kind === "device" ? await rosterAt(tx, actor.truckId, recordedAt) : null;
  const t = input.temperature ?? null;
  const [created] = await tx
    .insert(checkCall)
    .values({
      tripId,
      tripStopId: stopId,
      driverId,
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
  // A delayed or issue call tells the office (R25), naming the event above,
  // unless one of the same status on this trip already did so lately.
  if (
    (created.status === "delayed" || created.status === "issue") &&
    (await recentCount(
      tx,
      and(eq(checkCall.tripId, tripId), eq(checkCall.status, created.status), ne(checkCall.id, created.id)),
      CHECK_CALL_LIMITS.alertCoalesceSeconds,
    )) === 0
  ) {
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

export type CheckCallRecord = CheckCallRow & {
  owners: { driverId: string | null; coDriverId: string | null; truckId: string | null };
};

const withOwners = {
  call: checkCall,
  driverId: trip.driverId,
  coDriverId: trip.coDriverId,
  truckId: trip.truckId,
};
const recordOf = (r: {
  call: CheckCallRow;
  driverId: string | null;
  coDriverId: string | null;
  truckId: string | null;
}): CheckCallRecord => ({
  ...r.call,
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
    .where(eq(checkCall.id, id));
  return r ? recordOf(r) : undefined;
}

export type CheckCallQuery = {
  limit: number;
  after?: string | undefined;
  tripId?: string | undefined;
  since?: Date | undefined;
  // The caller's own trips only: as a driver, or a truck device's truck.
  owner?: { driverId: string } | { truckId: string } | "none" | undefined;
};

// Oldest first, by id (the order they were written).
export async function listCheckCalls(db: Pick<Tx, "select">, q: CheckCallQuery): Promise<CheckCallRecord[]> {
  const owner: SQL | undefined =
    q.owner === undefined
      ? undefined
      : q.owner === "none"
        ? sql`false`
        : "driverId" in q.owner
          ? or(eq(trip.driverId, q.owner.driverId), eq(trip.coDriverId, q.owner.driverId))
          : eq(trip.truckId, q.owner.truckId);
  const rows = await db
    .select(withOwners)
    .from(checkCall)
    .innerJoin(trip, eq(trip.id, checkCall.tripId))
    .where(
      and(
        owner,
        q.tripId ? eq(checkCall.tripId, q.tripId) : undefined,
        q.since ? gt(checkCall.createdAt, q.since) : undefined,
        q.after ? gt(checkCall.id, q.after) : undefined,
      ),
    )
    .orderBy(asc(checkCall.id))
    .limit(q.limit + 1);
  return rows.map(recordOf);
}
