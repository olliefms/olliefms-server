import { and, asc, eq, gt, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { driver, driverAwayDay, facility, loadStop, trip, tripStop, truckSeat } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { hourIn, midnight } from "../fleet/days.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { placeNearAgain } from "../geocoding/places.js";
import { localDay } from "../ifta/distance.js";
import { jurisdictionAt } from "../ifta/jurisdictions.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { payZoneOf } from "../settlements/compute.js";
import { type AwayDay, awayDays, type Seen, type TripSpan } from "./days.js";
import { type CountPayload, PER_DIEM_JOB, queuePerDiemCount } from "./queue.js";
import { MAX_DAYS_BACK, perDiemOn, termsFor } from "./terms.js";
import { tripSpans } from "./trips.js";

// The per_diem.count job: works out the days each driver was away and keeps
// them, for a company that pays anyone per diem. Hourly for the last week, and
// once a day as far back as MAX_DAYS_BACK, for tablets that were offline. A day
// is rewritten until a statement pays it, so a run is safe to repeat.

const DAY_MS = 86_400_000;
const LAST_WEEK = 7;
// Read before the first day written, to see the driver leave home.
const LEAD = 3;
const PER_RUN = 25;
const FULL_AT_HOUR = 4;
// One point of a truck for each of these.
const EVERY_SECONDS = 600;
// Positions no better than this don't say where a truck was.
const WORST_ACCURACY_METERS = 500;

type Ride = { truckId: string; from: number; to: number };

// Where the driver's trucks were while they were in them: by the seats, and by
// a trip where no seat says otherwise.
async function seenOf(
  tx: Tx,
  driverId: string,
  trips: Array<TripSpan & { truckId: string | null }>,
  since: Date,
  now: Date,
  zone: string,
): Promise<Seen[]> {
  const seats = await tx
    .select({ truckId: truckSeat.truckId, from: truckSeat.seatedAt, to: truckSeat.unseatedAt })
    .from(truckSeat)
    .where(
      and(
        eq(truckSeat.driverId, driverId),
        or(isNull(truckSeat.unseatedAt), gt(truckSeat.unseatedAt, since)),
        lte(truckSeat.seatedAt, now),
      ),
    );
  const rides: Ride[] = seats.map((s) => ({
    truckId: s.truckId,
    from: Math.max(s.from.getTime(), since.getTime()),
    to: (s.to ?? now).getTime(),
  }));
  for (const t of trips) {
    if (t.truckId && !rides.some((r) => r.from < t.to && r.to > t.from))
      rides.push({ truckId: t.truckId, from: Math.max(t.from, since.getTime()), to: t.to });
  }
  type Row = { at: string; lat: number; lng: number; phone: boolean };
  const own: Seen[] = [];
  const phone: Seen[] = [];
  for (const r of rides) {
    if (r.to <= r.from) continue;
    const { rows } = await tx.execute<Row>(sql`
      select distinct on (phone, slot) at, lat, lng, phone
      from (
        select extract(epoch from recorded_at) * 1000 as at, lat, lng, source = ${DRIVER_KIND} as phone,
          floor(extract(epoch from recorded_at) / ${EVERY_SECONDS}::int) as slot
        from position
        where truck_id = ${r.truckId}::uuid
          and recorded_at >= ${new Date(r.from).toISOString()}::timestamptz
          and recorded_at < ${new Date(r.to).toISOString()}::timestamptz
          and (source <> ${DRIVER_KIND} or driver_id = ${driverId}::uuid)
          and coalesce(accuracy_meters, 0) <= ${WORST_ACCURACY_METERS}::int
      ) p
      order by phone, slot, at`);
    for (const p of rows) (p.phone ? phone : own).push({ at: Number(p.at), lat: p.lat, lng: p.lng });
  }
  // Each source only for the days a better one is silent: the truck's own
  // devices, the driver's phone, and last the trips' stops.
  const stops: Seen[] = [];
  const ids = trips.map((t) => t.id);
  if (ids.length) {
    const rows = await tx
      .select({
        tripId: tripStop.tripId,
        arrived: tripStop.actualArrival,
        left: tripStop.actualDeparture,
        lat: facility.lat,
        lng: facility.lng,
      })
      .from(tripStop)
      .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .innerJoin(facility, sql`${facility.id} = coalesce(${tripStop.facilityId}, ${loadStop.facilityId})`)
      .where(inArray(tripStop.tripId, ids));
    for (const s of rows) {
      const t = trips.find((x) => x.id === s.tripId) as TripSpan;
      for (const at of [s.arrived?.getTime(), s.left?.getTime()]) {
        if (at === undefined || s.lat === null || s.lng === null) continue;
        if (at >= t.from && at <= t.to && at >= since.getTime() && at <= now.getTime())
          stops.push({ at, lat: s.lat, lng: s.lng, stop: true });
      }
    }
  }
  const out: Seen[] = [];
  const told = new Set<string>();
  for (const source of [own, phone, stops]) {
    const kept = source.filter((s) => !told.has(localDay(new Date(s.at), zone)));
    out.push(...kept);
    for (const s of kept) told.add(localDay(new Date(s.at), zone));
  }
  return out.sort((a, b) => a.at - b.at);
}

// Rewrites a driver's days since so many days ago. Days a statement paid stay.
export async function countDays(tx: Tx, driverId: string, daysBack: number, now = new Date()) {
  const crew = (await termsFor(tx, [driverId])).get(driverId);
  if (!crew) return;
  const zone = await payZoneOf(tx, driverId);
  const first = localDay(new Date(now.getTime() - daysBack * DAY_MS), zone);
  const since = new Date(midnight(first, zone, -LEAD));
  const trips = await tripSpans(tx, driverId, since, now);
  const seen = crew.homes.length ? await seenOf(tx, driverId, trips, since, now, zone) : [];
  const days = awayDays({
    seen,
    homes: crew.homes,
    homeMiles: crew.terms.homeMiles,
    trips,
    zone,
    since: since.getTime(),
    now: now.getTime(),
  }).filter((d) => d.day >= first);
  await writeDays(tx, driverId, first, days, now);
}

const unpaid = sql`(${driverAwayDay.settledMethod} is null or ${driverAwayDay.settledMethod} = 'none')`;

async function writeDays(tx: Tx, driverId: string, first: string, days: AwayDay[], now: Date) {
  const mine = and(eq(driverAwayDay.driverId, driverId), gte(driverAwayDay.day, first), unpaid);
  // In the order of the days here and in approveSettlement, so the two can't
  // wait on each other.
  const had = await tx
    .select({ day: driverAwayDay.day, correction: driverAwayDay.correction })
    .from(driverAwayDay)
    .where(mine)
    .orderBy(asc(driverAwayDay.day))
    .for("update");
  const gone = had.filter((h) => !days.some((d) => d.day === h.day));
  const of = (list: typeof had) => list.map((h) => h.day);
  const corrected = of(gone.filter((h) => h.correction !== null));
  const dropped = of(gone.filter((h) => h.correction === null));
  if (dropped.length) await tx.delete(driverAwayDay).where(and(mine, inArray(driverAwayDay.day, dropped)));
  if (corrected.length)
    await tx
      .update(driverAwayDay)
      .set({ found: null, unclear: false, countedAt: now })
      .where(and(mine, inArray(driverAwayDay.day, corrected)));
  for (const d of days.sort((a, b) => a.day.localeCompare(b.day))) {
    const row = {
      found: d.found,
      unclear: d.unclear,
      awayFrom: new Date(d.from),
      awayTo: new Date(d.to),
      place: d.place ? placeNearAgain(d.place.lat, d.place.lng) : null,
      lat: d.place?.lat ?? null,
      lng: d.place?.lng ?? null,
      jurisdiction: d.place ? jurisdictionAt(d.place.lat, d.place.lng) : null,
      tripId: d.tripId,
      countedAt: now,
    };
    await tx
      .insert(driverAwayDay)
      .values({ driverId, day: d.day, ...row })
      .onConflictDoUpdate({
        target: [driverAwayDay.driverId, driverAwayDay.day],
        set: row,
        setWhere: unpaid,
      });
  }
}

// Before a statement is started or approved, so that it has the days up to now.
export async function countNow(db: Db, driverId: string) {
  if (await perDiemOn(db)) await db.transaction((tx) => countDays(tx, driverId, MAX_DAYS_BACK));
}

// The hourly queueing, for the compliance scan.
export async function queuePerDiemIfOn(db: Db, now: Date) {
  if (!(await perDiemOn(db))) return;
  await queuePerDiemCount(db, hourIn(now, await fleetZone(db)) === FULL_AT_HOUR ? { full: true } : {});
}

export async function runCount(db: Db, payload: CountPayload, now = new Date()) {
  if (!(await perDiemOn(db))) return;
  const daysBack = payload.full ? MAX_DAYS_BACK : LAST_WEEK;
  const since = new Date(now.getTime() - (daysBack + LEAD) * DAY_MS);
  // Those with a trip or a seat since then, and those with days already kept.
  const crew = await db
    .select({ id: driver.id })
    .from(driver)
    .where(
      and(
        payload.after ? gt(driver.id, payload.after) : undefined,
        sql`(exists (select 1 from ${truckSeat} s where s.driver_id = ${driver}.id
              and (s.unseated_at is null or s.unseated_at > ${since.toISOString()}::timestamptz))
          or exists (select 1 from ${trip} t where (t.driver_id = ${driver}.id or t.co_driver_id = ${driver}.id)
              and t.dispatched_at is not null
              and coalesce(t.delivered_at, t.completed_at, t.cancelled_at, now()) > ${since.toISOString()}::timestamptz)
          or exists (select 1 from ${driverAwayDay} a where a.driver_id = ${driver}.id
              and a.day >= ${since.toISOString().slice(0, 10)}::date))`,
      ),
    )
    .orderBy(asc(driver.id))
    .limit(PER_RUN);
  let failed: unknown;
  for (const d of crew) {
    try {
      await db.transaction((tx) => countDays(tx, d.id, daysBack, now));
    } catch (err) {
      // One driver's trouble holds nobody else up; the run is tried again.
      console.error(`${PER_DIEM_JOB}: driver ${d.id}:`, err);
      failed = err;
    }
  }
  if (crew.length === PER_RUN) await queuePerDiemCount(db, { ...payload, after: crew.at(-1)?.id as string });
  if (failed) throw new RetryableJobError(failed instanceof Error ? failed.message : String(failed));
}

export function perDiemCountHandler(db: Db): JobHandler {
  return {
    kind: PER_DIEM_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    run: (payload) => runCount(db, payload as CountPayload),
  };
}
