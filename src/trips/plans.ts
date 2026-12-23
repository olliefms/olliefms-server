import { and, asc, desc, eq, gte, inArray, max, or, sql } from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type ConfirmedVia,
  driver,
  type TripPlan,
  trip,
  tripPlan,
  tripPlanDriver,
  tripStop,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { Problem } from "../http/problems.js";
import { changesBetween, grouped, type News, newsFor, planOf } from "./planChanges.js";
import type { TripRecord } from "./store.js";

// The versions of what a trip's crew was told, and how far each driver has got
// with them (docs/STATE_MACHINES.md section 55). What a driver has still to
// confirm is worked out when read, from the version they know and the newest,
// so a change taken back asks nothing.

type Reads = Pick<Tx, "select" | "selectDistinct">;
type Actor = SignedIn | { kind: "system" };

const behindOf = (stops: Array<{ id: string; actualDeparture: Date | null }>) =>
  new Set(stops.filter((s) => s.actualDeparture !== null).map((s) => s.id));

// The drivers a write is by: they know of it.
async function driversOf(tx: Tx, actor: Actor, truckId: string | null, at: Date): Promise<string[]> {
  if (actor.kind === "device") return actor.truckId === truckId ? rosterAt(tx, actor.truckId, at) : [];
  return actor.kind === "token" && actor.driverProfileId ? [actor.driverProfileId] : [];
}

export type Settled = {
  version: number;
  // Null: the trip's first version.
  was: TripPlan | null;
  now: TripPlan;
  behind: ReadonlySet<string>;
  // Drivers who made the change themselves.
  by: string[];
};

// Writes a new version when what the crew is told has changed, and gives it to
// drivers the trip is new to. The caller holds the fleet write lock and the
// trip's row. was: the trip before the write; without it a trip under way
// since before it had versions starts at what it is now. Empty when nothing
// changed, or nobody has the trip; two when a change made on a load or a
// facility was still waiting for its job: that one is not this actor's.
export async function settlePlans(
  tx: Tx,
  was: TripRecord | null,
  now: TripRecord,
  actor: Actor,
  at: Date,
): Promise<Settled[]> {
  const [versioned] = await tx
    .select({ version: tripPlan.version })
    .from(tripPlan)
    .where(eq(tripPlan.tripId, now.id))
    .limit(1);
  const earlier = versioned && was ? await settlePlan(tx, null, was, { kind: "system" }, at) : undefined;
  const settled = await settlePlan(tx, was, now, actor, at);
  return [earlier, settled].filter((s): s is Settled => s !== undefined);
}

async function settlePlan(
  tx: Tx,
  was: TripRecord | null,
  now: TripRecord,
  actor: Actor,
  at: Date,
): Promise<Settled | undefined> {
  const next = planOf(now);
  if (!next) return undefined;
  let [last] = await tx
    .select({ version: tripPlan.version, plan: tripPlan.plan })
    .from(tripPlan)
    .where(eq(tripPlan.tripId, now.id))
    .orderBy(desc(tripPlan.version))
    .limit(1);
  const behind = behindOf(now.stops);
  const write = (version: number, plan: TripPlan) =>
    tx.insert(tripPlan).values({ tripId: now.id, version, plan, at });
  // Sent this version: it is where each starts from, whatever they knew.
  const give = async (version: number, drivers: string[]) => {
    if (!drivers.length) return;
    await tx
      .insert(tripPlanDriver)
      .values(drivers.map((driverId) => ({ tripId: now.id, driverId, knownVersion: version })))
      .onConflictDoUpdate({
        target: [tripPlanDriver.tripId, tripPlanDriver.driverId],
        set: { knownVersion: version },
      });
  };
  const before = !last && was ? planOf(was) : undefined;
  if (before?.state === "under_way") {
    last = { version: 1, plan: before };
    await write(1, before);
    await give(
      1,
      before.drivers.map((d) => d.id),
    );
  }
  if (!last) {
    if (next.state !== "under_way") return undefined;
    await write(1, next);
    await give(
      1,
      next.drivers.map((d) => d.id),
    );
    return { version: 1, was: null, now: next, behind, by: [] };
  }
  const old = last.plan;
  // Nobody has it, and nobody is getting it.
  if (old.state !== "under_way" && next.state !== "under_way") return undefined;
  if (old.state === next.state && !changesBetween(old, next, behind).length) return undefined;
  const version = last.version + 1;
  await write(version, next);
  const by = await driversOf(tx, actor, now.truckId, at);
  // A confirmation under way is waited for, or waits and then sees this version.
  await tx
    .select({ driverId: tripPlanDriver.driverId })
    .from(tripPlanDriver)
    .where(eq(tripPlanDriver.tripId, now.id))
    .orderBy(asc(tripPlanDriver.driverId))
    .for("update");
  const rows = await standings(tx, [now.id]);
  const held = next.state === "under_way" ? next.drivers.map((d) => d.id) : [];
  const start = [...new Set([...held, ...by])].filter((id) => {
    const row = rows.find((r) => r.driverId === id);
    if (!row) return held.includes(id);
    const knew = row.plans.get(row.knownVersion);
    // New to them again: it was taken back or given to another, and they know.
    if (knew?.state !== "under_way" || !knew.drivers.some((d) => d.id === id)) return held.includes(id);
    // Their own change, with nothing else outstanding.
    return by.includes(id) && newsFor(id, knew, old, behind) === null;
  });
  await give(version, start);
  return { version, was: old, now: next, behind, by };
}

type Standing = {
  tripId: string;
  driverId: string;
  driverName: string;
  knownVersion: number;
  confirmedVersion: number | null;
  confirmedAt: Date | null;
  confirmedVia: ConfirmedVia | null;
  latest: number;
  // From the version they know to the newest, when those differ.
  plans: Map<number, TripPlan>;
  ats: Map<number, Date>;
};

async function standings(db: Reads, tripIds: string[], driverId?: string): Promise<Standing[]> {
  if (!tripIds.length) return [];
  const newest = db
    .select({ tripId: tripPlan.tripId, latest: max(tripPlan.version).as("latest") })
    .from(tripPlan)
    .where(inArray(tripPlan.tripId, tripIds))
    .groupBy(tripPlan.tripId)
    .as("newest");
  const rows = await db
    .select({ row: tripPlanDriver, name: driver.name, latest: newest.latest })
    .from(tripPlanDriver)
    .innerJoin(newest, eq(newest.tripId, tripPlanDriver.tripId))
    .innerJoin(driver, eq(driver.id, tripPlanDriver.driverId))
    .where(driverId ? eq(tripPlanDriver.driverId, driverId) : undefined)
    .orderBy(asc(tripPlanDriver.tripId), asc(tripPlanDriver.driverId));
  const from = new Map<string, number>();
  for (const { row, latest } of rows) {
    if (row.knownVersion < Number(latest))
      from.set(row.tripId, Math.min(row.knownVersion, from.get(row.tripId) ?? row.knownVersion));
  }
  const plans = from.size
    ? await db
        .select()
        .from(tripPlan)
        .where(or(...[...from].map(([id, v]) => and(eq(tripPlan.tripId, id), gte(tripPlan.version, v)))))
        .orderBy(asc(tripPlan.version))
    : [];
  const byTrip = grouped(plans, (p) => p.tripId);
  return rows.map(({ row, name, latest }) => {
    const own = (byTrip.get(row.tripId) ?? []).filter((p) => p.version >= row.knownVersion);
    return {
      tripId: row.tripId,
      driverId: row.driverId,
      driverName: name,
      knownVersion: row.knownVersion,
      confirmedVersion: row.confirmedVersion,
      confirmedAt: row.confirmedAt,
      confirmedVia: row.confirmedVia,
      latest: Number(latest),
      plans: new Map(own.map((p) => [p.version, p.plan])),
      ats: new Map(own.map((p) => [p.version, p.at])),
    };
  });
}

// A trip that ended or went to another driver stops asking after this long.
const ENDED_ASKS_MS = 7 * 86_400_000;

export type DriverNews = News & {
  // Since when they have not known: the first of the versions, up to now,
  // that are all this news to them.
  since: Date;
};
export type DriverStanding = {
  tripId: string;
  driver: { id: string; name: string };
  onTrip: boolean;
  // The version to confirm.
  version: number;
  news: DriverNews | null;
  confirmed: { version: number; at: Date; via: ConfirmedVia } | null;
};

// How each driver these trips were sent to stands, by trip. A trip delivered
// asks nothing more.
export async function driverStandings(
  db: Reads,
  trips: Array<
    Pick<TripRecord, "id" | "status" | "driverId" | "coDriverId"> & {
      stops: Array<{ id: string; actualDeparture: Date | null }>;
    }
  >,
  opts: { now: Date; driverId?: string | undefined },
): Promise<Map<string, DriverStanding[]>> {
  const rows = await standings(
    db,
    trips.map((t) => t.id),
    opts.driverId,
  );
  const out = new Map<string, DriverStanding[]>();
  for (const r of rows) {
    const t = trips.find((x) => x.id === r.tripId);
    if (!t) continue;
    const behind = behindOf(t.stops);
    const over = t.status === "delivered" || t.status === "completed";
    const knew = r.plans.get(r.knownVersion);
    const newsAt = (v: number) => {
      const plan = r.plans.get(v);
      return knew && plan ? newsFor(r.driverId, knew, plan, behind) : null;
    };
    let news: DriverNews | null = null;
    const latest = over ? null : newsAt(r.latest);
    if (latest) {
      let first = r.latest;
      // An end counts from when it ended, not from a change before it.
      while (first - 1 > r.knownVersion && newsAt(first - 1)?.what === latest.what) first--;
      const since = r.ats.get(first) as Date;
      if (latest.what === "changed" || opts.now.getTime() - since.getTime() < ENDED_ASKS_MS)
        news = { ...latest, since };
    }
    const list = out.get(r.tripId) ?? [];
    list.push({
      tripId: r.tripId,
      driver: { id: r.driverId, name: r.driverName },
      onTrip: r.driverId === t.driverId || r.driverId === t.coDriverId,
      version: r.latest,
      news,
      confirmed:
        r.confirmedVersion !== null && r.confirmedAt && r.confirmedVia
          ? { version: r.confirmedVersion, at: r.confirmedAt, via: r.confirmedVia }
          : null,
    });
    out.set(r.tripId, list);
  }
  return out;
}

export type WaitingTrip = {
  id: string;
  tripNumber: string;
  status: TripRecord["status"];
  driverId: string | null;
  coDriverId: string | null;
  truckId: string | null;
  standings: DriverStanding[];
};

// The trips with something for a driver to confirm: anybody's, one driver's,
// or those of one truck. Oldest first.
export async function waitingTrips(
  db: Reads,
  of: { driverId: string } | { truckId: string } | "all",
  now: Date,
  tripId?: string,
): Promise<WaitingTrip[]> {
  const behind = sql`${tripPlanDriver.knownVersion} < (select max(p.version) from ${tripPlan} p
    where p.trip_id = ${tripPlanDriver}.trip_id)`;
  const rows = await db
    .selectDistinct({
      id: trip.id,
      tripNumber: trip.tripNumber,
      status: trip.status,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      truckId: trip.truckId,
    })
    .from(tripPlanDriver)
    .innerJoin(trip, eq(trip.id, tripPlanDriver.tripId))
    .where(
      and(
        behind,
        inArray(trip.status, ["planned", "assigned", "dispatched", "in_transit", "cancelled"]),
        // One cancelled long ago asks nobody anything.
        or(sql`${trip.cancelledAt} is null`, gte(trip.cancelledAt, new Date(now.getTime() - ENDED_ASKS_MS))),
        of === "all"
          ? undefined
          : "driverId" in of
            ? eq(tripPlanDriver.driverId, of.driverId)
            : eq(trip.truckId, of.truckId),
        tripId ? eq(trip.id, tripId) : undefined,
      ),
    )
    .orderBy(asc(trip.id));
  if (!rows.length) return [];
  const stops = await db
    .select({ tripId: tripStop.tripId, id: tripStop.id, actualDeparture: tripStop.actualDeparture })
    .from(tripStop)
    .where(
      inArray(
        tripStop.tripId,
        rows.map((r) => r.id),
      ),
    );
  const byTrip = grouped(stops, (s) => s.tripId);
  const found = await driverStandings(
    db,
    rows.map((r) => ({ ...r, stops: byTrip.get(r.id) ?? [] })),
    { now, driverId: of !== "all" && "driverId" in of ? of.driverId : undefined },
  );
  return rows.flatMap((r) => {
    const waiting = (found.get(r.id) ?? []).filter(
      // A tablet speaks for the crew the trip has now.
      (s) => s.news && (of === "all" || "driverId" in of || s.onTrip),
    );
    return waiting.length ? [{ ...r, standings: waiting }] : [];
  });
}

// The number of the newest version of each trip that has one.
export async function planVersions(db: Reads, tripIds: string[]): Promise<Map<string, number>> {
  if (!tripIds.length) return new Map();
  const rows = await db
    .select({ tripId: tripPlan.tripId, version: max(tripPlan.version) })
    .from(tripPlan)
    .where(inArray(tripPlan.tripId, tripIds))
    .groupBy(tripPlan.tripId);
  return new Map(rows.map((r) => [r.tripId, Number(r.version)]));
}

// A driver has seen the trip as it was in this version. An older one than they
// confirmed already changes nothing, so entries sent late or twice do no harm.
// False when the trip was never sent to this driver.
export async function confirmPlan(
  tx: Tx,
  actor: SignedIn,
  c: { tripId: string; driverId: string; version: number; via: ConfirmedVia },
  now = new Date(),
): Promise<boolean> {
  const mine = and(eq(tripPlanDriver.tripId, c.tripId), eq(tripPlanDriver.driverId, c.driverId));
  const [row] = await tx.select().from(tripPlanDriver).where(mine).for("update");
  if (!row) return false;
  const latest = (await planVersions(tx, [c.tripId])).get(c.tripId) ?? 0;
  if (c.version > latest) {
    throw new Problem(400, "validation", "Bad Request", `version: the trip is at version ${latest}`);
  }
  if (row.confirmedVersion !== null && row.confirmedVersion >= c.version) return true;
  const plans = await tx
    .select({ version: tripPlan.version, plan: tripPlan.plan })
    .from(tripPlan)
    .where(and(eq(tripPlan.tripId, c.tripId), inArray(tripPlan.version, [c.version, latest])));
  const theirs = (version: number) => {
    const plan = plans.find((p) => p.version === version)?.plan;
    return plan?.state === "under_way" && plan.drivers.some((d) => d.id === c.driverId);
  };
  // They know it ended, but it has been theirs again since: what is new is
  // still told against the last version they had.
  const ended = !theirs(c.version) && theirs(latest);
  await tx
    .update(tripPlanDriver)
    .set({
      knownVersion: ended ? row.knownVersion : Math.max(row.knownVersion, c.version),
      confirmedVersion: c.version,
      confirmedAt: now,
      confirmedBy: actor.principalId,
      confirmedVia: c.via,
    })
    .where(mine);
  const [t] = await tx
    .select({ driverId: trip.driverId, coDriverId: trip.coDriverId, truckId: trip.truckId })
    .from(trip)
    .where(eq(trip.id, c.tripId));
  writeEvent(tx, {
    type: "trip.updated",
    entityKind: "trip",
    entityId: c.tripId,
    actor,
    payload: {
      changed: ["confirmations"],
      confirmation: { driverId: c.driverId, version: c.version, via: c.via },
      owners: {
        driverIds: [t?.driverId, t?.coDriverId].filter((d): d is string => !!d),
        truckId: t?.truckId ?? null,
      },
    },
  });
  return true;
}
