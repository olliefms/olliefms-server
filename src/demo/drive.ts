import { and, asc, desc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { recordCheckCall } from "../checkCalls/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import {
  customer,
  device,
  driverHours,
  facility,
  load,
  position,
  principal,
  tenant,
  trip,
  truck,
} from "../db/schema/index.js";
import { lockFleet } from "../fleet/common.js";
import { placeNearAgain } from "../geocoding/places.js";
import { recordHours } from "../hos/store.js";
import { distanceMeters } from "../positions/geofence.js";
import { type PositionPoint, recordPositions } from "../positions/store.js";
import { ownMap } from "../routing/highways.js";
import { askSoon } from "../routing/job.js";
import type { Point } from "../routing/legs.js";
import { requireTenantId } from "../tenancy/context.js";
import { completeTrip, createTrip, dispatchTrip, findTrip, updateTripStop } from "../trips/store.js";
import { demoActor, endTrip } from "./data.js";
import {
  type Fleet,
  fleetOf,
  hoursLeft,
  milesBetween,
  PLACE_KEYS,
  placeAt,
  sampleLoad,
  YARD,
} from "./fleet.js";

// Drives the trucks of a visitor's demo and gives them work, at real speed, over
// the server's own map of main roads (docs/design/demo-company.md, DM16).
//
// Nothing is remembered between runs. Where a truck is follows from the records:
// when it left its last stop, and how long the road from there is. So a visitor
// can change anything, a trip of their own making is driven too once it is
// dispatched, and a company nobody looked at for hours is brought up to date in
// one go when somebody comes back.
//
// Left alone: the truck of the driver a visitor signs in as, and any with a
// tablet in use, whose trips are theirs to drive.

const MINUTE = 60_000;
const HOUR = 3_600_000;
const MPH = 54;
// Slower than they drive, for what the office plans by.
const PLANNED_MPH = 48;
// A lane fits a day's driving, so that most trucks are on time.
const SHORTEST_LANE = 120;
const LONGEST_LANE = 480;
const NEARBY_METERS = 320_000;
// Of the trucks in a demo that waits for its visitor, those that run late, for
// the office to see.
const LATE_AT_THE_START = [4, 8];
// The visitor's own trip is made anew for them when it is older than this.
const STALE_FOR_VISITOR_MS = 30 * MINUTE;
// Two stops, an arrival and a departure each, with room for stops added.
const STEPS = 12;
// How far back work is made up for a truck that has been idle.
const CATCH_UP_MS = 6 * HOUR;
const ROUNDS = 2;
const TABLET_IN_USE_MS = 2 * HOUR;
// A person's own trip is put aside once it is this late and nobody touched it.
// So is one the server can't drive: to a place with no road or not on the map.
const FORGOTTEN_MS = 4 * HOUR;
// Loads that wait for somebody to plan them.
const BOARD = 3;
const ROADS_KEPT = 400;

// The same for the same record each time, so a truck's pace never jumps.
const pick = (id: string, n: number) => Number.parseInt(id.slice(-6), 16) % n;

type Road = { line: Point[]; miles: number };
const roads = new Map<string, Road | null>();
async function roadBetween(from: Point, to: Point): Promise<Road | null> {
  const key = [from.lat, from.lng, to.lat, to.lng].map((v) => v.toFixed(4)).join();
  let road = roads.get(key);
  if (road === undefined) {
    const found = await ownMap.route(from, to, false);
    road = found && found.line.length > 1 ? { line: found.line, miles: found.miles } : null;
    if (roads.size >= ROADS_KEPT) roads.delete(roads.keys().next().value as string);
    roads.set(key, road);
  }
  return road;
}

function along(line: Point[], part: number): Point & { heading: number } {
  const steps = line.slice(1).map((p, i) => {
    const a = line[i] as Point;
    return { a, b: p, m: distanceMeters(a.lat, a.lng, p.lat, p.lng) };
  });
  let left = steps.reduce((sum, s) => sum + s.m, 0) * Math.min(1, Math.max(0, part));
  let at = steps[0] as (typeof steps)[number];
  for (const s of steps) {
    at = s;
    if (left <= s.m) break;
    left -= s.m;
  }
  const f = at.m > 0 ? Math.min(1, left / at.m) : 0;
  const { a, b } = at;
  const east = (b.lng - a.lng) * Math.cos((a.lat * Math.PI) / 180);
  const heading = (Math.round((Math.atan2(east, b.lat - a.lat) * 180) / Math.PI) + 360) % 360;
  return { lat: a.lat + (b.lat - a.lat) * f, lng: a.lng + (b.lng - a.lng) * f, heading };
}

type Seen = Omit<PositionPoint, "recordedAt" | "truckId" | "driverId">;

// Takes a trip as far as it has come by now, and says where its truck is.
async function advance(tx: Tx, actor: SignedIn, tripId: string, now: Date): Promise<Seen | undefined> {
  for (let i = 0; i < STEPS; i += 1) {
    const row = await findTrip(tx, tripId);
    if (!row?.truckId || !row.dispatchedAt || row.completedAt || row.cancelledAt) return undefined;
    const stops = row.stops.filter((s) => s.skippedAt === null);
    const at = stops.findIndex((s) => s.actualDeparture === null);
    const stop = stops[at];
    const before = stops[at - 1];
    if (!stop) {
      await completeTrip(tx, actor, tripId, now);
      return undefined;
    }
    const here = stop.directions.at;
    if (stop.actualArrival) {
      const leaves = new Date(stop.actualArrival.getTime() + (25 + pick(stop.id, 30)) * MINUTE);
      if (leaves > now) return here ? { ...here, speedMph: 0 } : undefined;
      await updateTripStop(tx, actor, tripId, stop.id, { actualDeparture: leaves.toISOString() }, now);
      const next = stops[at + 1]?.directions.at;
      if (row.driverId && here && next) {
        // Enough left for the road ahead.
        const ahead = (((await roadBetween(here, next))?.miles ?? 0) / PLANNED_MPH) * 60;
        const driven = Math.max(0, Math.min(pick(stop.id, 500), 570 - Math.ceil(ahead)));
        await recordHours(tx, actor, row.driverId, { ...hoursLeft(driven), asOf: leaves }, now);
      }
      continue;
    }
    if (!here) return undefined;
    const from = before?.actualDeparture
      ? before.directions.at
      : await cameFrom(tx, row.truckId, row.dispatchedAt);
    const set = before?.actualDeparture ?? new Date(row.dispatchedAt.getTime() + 10 * MINUTE);
    if (!from) return undefined;
    const road = await roadBetween(from, here);
    if (!road) return undefined;
    const mph = MPH + pick(tripId, 7);
    const arrives = new Date(set.getTime() + Math.max(5 * MINUTE, (road.miles / mph) * HOUR));
    if (arrives <= now) {
      await updateTripStop(tx, actor, tripId, stop.id, { actualArrival: arrives.toISOString() }, now);
      continue;
    }
    if (set >= now) return { ...from, speedMph: 0 };
    const { heading, ...spot } = along(
      road.line,
      (now.getTime() - set.getTime()) / (arrives.getTime() - set.getTime()),
    );
    // Now and then a driver calls in: once a leg, for some legs.
    const halfway = set.getTime() + (arrives.getTime() - set.getTime()) / 2;
    if (
      before &&
      pick(stop.id, 2) === 0 &&
      now.getTime() > halfway &&
      !(await calledSince(tx, tripId, set))
    ) {
      const near = placeNearAgain(spot.lat, spot.lng);
      await recordCheckCall(
        tx,
        actor,
        tripId,
        { status: "en_route", ...(near ? { location: `Near ${near}` } : {}), notes: "Rolling, no trouble" },
        () => true,
        now,
      );
    }
    return {
      ...spot,
      headingDegrees: heading,
      speedMph: mph + 2 + Math.round(3 * Math.sin(now.getTime() / 90_000)),
    };
  }
  return undefined;
}

async function calledSince(tx: Tx, tripId: string, since: Date): Promise<boolean> {
  const { rows } = await tx.execute(
    sql`select 1 from check_call where trip_id = ${tripId} and recorded_at >= ${since.toISOString()}::timestamptz limit 1`,
  );
  return rows.length > 0;
}

// Where a truck was when it was sent: its last known place by then or where its
// last trip ended, whichever is newer, else the yard. Positions are only written
// while somebody looks, so the last can be from the middle of a trip long over.
async function cameFrom(tx: Tx, truckId: string, by: Date): Promise<Point> {
  const [last] = await tx
    .select({ lat: position.lat, lng: position.lng, at: position.recordedAt })
    .from(position)
    .where(and(eq(position.truckId, truckId), lte(position.recordedAt, by)))
    .orderBy(desc(position.recordedAt))
    .limit(1);
  const stop = (await lastStop(tx, truckId))?.stop;
  const left = stop?.actualDeparture;
  if (stop?.directions.at && left && left <= by && (!last || left > last.at)) return stop.directions.at;
  return last ? { lat: last.lat, lng: last.lng } : YARD;
}

const openTrips = (tx: Tx, truckId: string) =>
  tx
    .select({ id: trip.id, status: trip.status, updatedAt: trip.updatedAt })
    .from(trip)
    .where(
      and(
        eq(trip.truckId, truckId),
        inArray(trip.status, ["planned", "assigned", "dispatched", "in_transit"]),
      ),
    )
    .orderBy(asc(trip.createdAt));

async function lastStop(tx: Tx, truckId: string) {
  const [last] = await tx
    .select({ id: trip.id, completedAt: trip.completedAt })
    .from(trip)
    .where(and(eq(trip.truckId, truckId), sql`${trip.completedAt} is not null`))
    .orderBy(desc(trip.completedAt))
    .limit(1);
  if (!last) return undefined;
  const stop = (await findTrip(tx, last.id))?.stops.filter((s) => s.skippedAt === null).at(-1);
  return { stop, completedAt: last.completedAt as Date };
}

// The key of the place a truck's last trip ended at, and when it did.
async function lastEnd(tx: Tx, fleet: Fleet, truckId: string) {
  const last = await lastStop(tx, truckId);
  if (!last) return undefined;
  const { stop } = last;
  const key = Object.entries(fleet.places).find(([, id]) => id === stop?.place.id)?.[0];
  return { key, at: stop?.actualDeparture ?? last.completedAt };
}

// A load for a truck, and the trip that hauls it, as if planned at that moment.
async function giveWork(
  tx: Tx,
  actor: SignedIn,
  fleet: Fleet,
  crew: Fleet["crews"][number],
  start: string | undefined,
  at: Date,
  customers: number[],
  late: boolean,
): Promise<void> {
  const here = await cameFrom(tx, crew.truckId, at);
  const near = PLACE_KEYS.filter((k) => {
    const p = placeAt(k);
    return distanceMeters(here.lat, here.lng, p.lat, p.lng) < NEARBY_METERS;
  });
  const from = start ?? pickOf(near.length ? near : PLACE_KEYS, crew.truckId);
  const lane = laneFrom(from, customers);
  // The way to the pickup, and a night's rest when both legs are more than a day.
  const empty = ((await roadBetween(here, placeAt(from)))?.miles ?? 0) / MPH;
  const loaded = lane.miles / PLANNED_MPH;
  const rest = empty + loaded > 9.5 ? 10.5 : 0;
  const pickup = halfHour(at.getTime() + Math.max(1, empty + 0.75) * HOUR);
  const delivery = late
    ? halfHour(at.getTime() + (empty + loaded - 1) * HOUR)
    : halfHour(pickup.getTime() + (loaded + 3 + rest) * HOUR);
  const made = await sampleLoad(tx, actor, fleet, lane, pickup, delivery, at);
  const planned = await createTrip(
    tx,
    actor,
    {
      truckId: crew.truckId,
      driverId: crew.driverId,
      trailersFollowTruck: true,
      stops: made.stops.map((s) => ({ loadStopId: s.id })),
    },
    at,
  );
  await dispatchTrip(tx, actor, planned.id, at);
  if (await hoursAreOurs(tx, actor, crew.driverId))
    await recordHours(tx, actor, crew.driverId, { ...hoursLeft(0), asOf: at }, at);
}

// Whether nobody but the server said what hours a driver has left.
async function hoursAreOurs(tx: Tx, actor: SignedIn, driverId: string): Promise<boolean> {
  const [last] = await tx
    .select({ by: driverHours.createdBy })
    .from(driverHours)
    .where(eq(driverHours.driverId, driverId))
    .orderBy(desc(driverHours.asOf), desc(driverHours.id))
    .limit(1);
  return !last || last.by === actor.principalId;
}

const halfHour = (ms: number) => new Date(Math.ceil(ms / (30 * MINUTE)) * 30 * MINUTE);
const pickOf = (keys: readonly string[], id: string) => keys[pick(id, keys.length)] as string;

function laneFrom(from: string, customers: number[]) {
  const ends = PLACE_KEYS.filter((k) => {
    const miles = milesBetween(from, k);
    return miles >= SHORTEST_LANE && miles <= LONGEST_LANE;
  });
  const to = ends[Math.floor(Math.random() * ends.length)] as string;
  return {
    from,
    to,
    customer: customers[Math.floor(Math.random() * customers.length)] as number,
    miles: milesBetween(from, to),
  };
}

// The customers (by their place in the fleet's list) that a new load can be for.
// None when something else it needs is gone.
async function customersFor(tx: Tx, fleet: Fleet): Promise<number[]> {
  const ids = Object.values(fleet.places);
  const there = await tx
    .select({ id: facility.id })
    .from(facility)
    .where(and(inArray(facility.id, ids), isNull(facility.archivedAt)));
  if (there.length !== ids.length) return [];
  const open = await tx
    .select({ id: customer.id })
    .from(customer)
    .where(and(inArray(customer.id, fleet.customers), isNull(customer.archivedAt)));
  return fleet.customers.flatMap((id, i) => (open.some((c) => c.id === id) ? [i] : []));
}

async function inTheirHands(tx: Tx, now: Date): Promise<Set<string>> {
  const rows = await tx
    .select({ truckId: device.truckId })
    .from(device)
    .innerJoin(principal, and(eq(principal.id, device.id), eq(principal.status, "active")))
    .where(
      sql`${principal.lastSeenAt} > ${new Date(now.getTime() - TABLET_IN_USE_MS).toISOString()}::timestamptz`,
    );
  return new Set(rows.map((r) => r.truckId));
}

// Brings the current tenant's fleet up to now. Fresh: a company just made, whose
// trucks are put at different points of their day.
export async function driveFleet(db: Db, now = new Date(), fresh = false): Promise<void> {
  const fleet = await fleetOf(db);
  if (!fleet) return;
  const [mine] = await db
    .select({ usedAt: tenant.demoUsedAt, givenAt: tenant.demoGivenAt })
    .from(tenant)
    .where(eq(tenant.id, requireTenantId()));
  const waiting = mine?.usedAt === null;
  const places: Array<PositionPoint> = [];
  const theirs = await db.transaction((tx) => inTheirHands(tx, now));
  for (const [i, crew] of fleet.crews.entries()) {
    const personal = i === 0 || theirs.has(crew.truckId);
    // One truck's trouble, whatever a visitor did to it, stops no other.
    try {
      const seen = await db.transaction(async (tx) => {
        await lockFleet(tx);
        const actor = await demoActor(tx);
        return personal
          ? lookAfter(tx, actor, fleet, crew, now, i === 0 ? (mine?.givenAt ?? null) : null)
          : work(tx, actor, fleet, crew, i, now, fresh, waiting);
      });
      if (seen) places.push({ ...seen, recordedAt: now, truckId: crew.truckId, driverId: null });
    } catch (err) {
      console.warn(`demo: truck ${crew.truckId} was left where it is: ${(err as Error).message}`);
    }
  }
  // Trucks the visitor added, on trips they made.
  const known = fleet.crews.map((c) => c.truckId);
  const added = await db
    .select({ id: trip.id, truckId: trip.truckId })
    .from(trip)
    .innerJoin(truck, eq(truck.id, trip.truckId))
    .where(
      and(
        inArray(trip.status, ["dispatched", "in_transit"]),
        sql`not (${trip.truckId} = any(${sql.param(known)}::uuid[]))`,
      ),
    )
    .limit(20);
  for (const t of added) {
    if (!t.truckId || theirs.has(t.truckId)) continue;
    const truckId = t.truckId;
    try {
      const seen = await db.transaction(async (tx) => {
        await lockFleet(tx);
        return advance(tx, await demoActor(tx), t.id, now);
      });
      if (seen) places.push({ ...seen, recordedAt: now, truckId, driverId: null });
    } catch (err) {
      console.warn(`demo: truck ${truckId} was left where it is: ${(err as Error).message}`);
    }
  }
  await db.transaction(async (tx) => {
    await recordPositions(tx, await demoActor(tx), "integration", places, {
      minIntervalSeconds: 0,
      hourlyLimit: 0,
    });
    await askSoon(tx);
  });
  // By itself, so that nothing wrong with a new load stops the trucks.
  try {
    await db.transaction(async (tx) => {
      await lockFleet(tx);
      await fillBoard(tx, await demoActor(tx), fleet, now);
    });
  } catch (err) {
    console.warn(`demo: no new loads: ${(err as Error).message}`);
  }
}

// A truck the server drives: on with its trip, and another when that is over.
async function work(
  tx: Tx,
  actor: SignedIn,
  fleet: Fleet,
  crew: Fleet["crews"][number],
  index: number,
  now: Date,
  fresh: boolean,
  waiting: boolean,
): Promise<Seen | undefined> {
  for (let round = 0; round <= ROUNDS; round += 1) {
    const open = await openTrips(tx, crew.truckId);
    const current = open.find((t) => t.status === "dispatched" || t.status === "in_transit");
    if (current) {
      const seen = await advance(tx, actor, current.id, now);
      if (seen) return seen;
      const still = (await openTrips(tx, crew.truckId)).find((t) => t.id === current.id);
      if (still && !(await endForgotten(tx, actor, still, now))) return undefined;
      continue;
    }
    // Planned by somebody and not sent yet: theirs to send.
    const customers = await customersFor(tx, fleet);
    if (open.length || !customers.length || !(await atWork(tx, crew))) return undefined;
    const end = await lastEnd(tx, fleet, crew.truckId);
    // At the start each is some way into its day.
    const at =
      fresh && round === 0
        ? new Date(now.getTime() - (30 + index * 29) * MINUTE)
        : new Date(
            Math.max(
              (end?.at ?? now).getTime() + (10 + pick(crew.truckId, 25)) * MINUTE,
              now.getTime() - CATCH_UP_MS,
            ),
          );
    if (at > now) return undefined;
    await giveWork(
      tx,
      actor,
      fleet,
      crew,
      end?.key,
      at,
      customers,
      waiting && LATE_AT_THE_START.includes(index),
    );
  }
  return undefined;
}

// Ends a trip that is long late and that nobody touched. Whether it did.
async function endForgotten(
  tx: Tx,
  actor: SignedIn,
  open: Awaited<ReturnType<typeof openTrips>>[number],
  now: Date,
): Promise<boolean> {
  const longAgo = (at: Date) => now.getTime() - at.getTime() >= FORGOTTEN_MS;
  if (open.status === "planned" || open.status === "assigned" || !longAgo(open.updatedAt)) return false;
  const next = (await findTrip(tx, open.id))?.stops.find((s) => !s.actualDeparture && !s.skippedAt);
  if (next?.plannedStart && !longAgo(next.plannedStart)) return false;
  await endTrip(tx, actor, open.id, now);
  return true;
}

// A truck in a person's hands: only its work is seen to, so that there is always
// a trip to try things on.
async function lookAfter(
  tx: Tx,
  actor: SignedIn,
  fleet: Fleet,
  crew: Fleet["crews"][number],
  now: Date,
  // When the demo was given to its visitor, for the truck they drive in it.
  givenAt: Date | null,
): Promise<undefined> {
  const [open] = await openTrips(tx, crew.truckId);
  // Made while the demo waited for them: they get one that isn't late already.
  const stale = open && givenAt && givenAt.getTime() - open.updatedAt.getTime() > STALE_FOR_VISITOR_MS;
  if (stale) await endTrip(tx, actor, open.id, now);
  else if (open && !(await endForgotten(tx, actor, open, now))) return;
  const customers = await customersFor(tx, fleet);
  if (!customers.length || !(await atWork(tx, crew))) return;
  const end = await lastEnd(tx, fleet, crew.truckId);
  await giveWork(tx, actor, fleet, crew, end?.key, now, customers, false);
}

// Whether the truck still has its driver and may be sent out.
async function atWork(tx: Tx, crew: Fleet["crews"][number]): Promise<boolean> {
  const { rows } = await tx.execute(sql`
    select 1 from truck t
    join driver d on d.id = ${crew.driverId} and d.archived_at is null
    where t.id = ${crew.truckId} and t.archived_at is null and t.out_of_service_at is null
      and not exists (select 1 from trip x where x.driver_id = d.id and x.status in ('dispatched', 'in_transit'))`);
  return rows.length > 0;
}

// Loads nobody has planned yet, for a visitor to try dispatching with.
async function fillBoard(tx: Tx, actor: SignedIn, fleet: Fleet, now: Date): Promise<void> {
  const customers = await customersFor(tx, fleet);
  if (!customers.length) return;
  const waiting = await tx
    .select({ id: load.id })
    .from(load)
    .where(
      and(
        eq(load.status, "open"),
        sql`not exists (select 1 from trip_stop s join load_stop l on l.id = s.load_stop_id where l.load_id = ${load.id})`,
      ),
    )
    .limit(BOARD);
  for (let i = waiting.length; i < BOARD; i += 1) {
    const from = PLACE_KEYS[Math.floor(Math.random() * PLACE_KEYS.length)] as string;
    const lane = laneFrom(from, customers);
    const pickup = new Date(Math.ceil(now.getTime() / HOUR) * HOUR + (4 + i * 9) * HOUR);
    const delivery = new Date(pickup.getTime() + (lane.miles / PLANNED_MPH + 3) * HOUR);
    await sampleLoad(tx, actor, fleet, lane, pickup, delivery, now);
  }
}
