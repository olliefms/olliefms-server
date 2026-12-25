import { and, asc, eq, gt, gte, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import { driver, driverAwayDay, trip, truckSeat } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { hourIn, midnight } from "../fleet/days.js";
import { placeNearAgain } from "../geocoding/places.js";
import { localDay } from "../ifta/distance.js";
import { jurisdictionAt } from "../ifta/jurisdictions.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { payZoneOf } from "../settlements/compute.js";
import { markCounted, nextDay } from "./counted.js";
import { type AwayDay, awayDays } from "./days.js";
import { type CountPayload, PER_DIEM_JOB, queuePerDiemCount } from "./queue.js";
import { seenOf } from "./seen.js";
import { MAX_DAYS_BACK, perDiemOn, termsFor } from "./terms.js";
import { crewTrips } from "./trips.js";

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

// How far back days may be rewritten: no farther than there are locations to
// work them out from again.
const reach = (daysBack: number, retentionDays: number) =>
  retentionDays > 0 ? Math.min(daysBack, retentionDays - LEAD - 1) : daysBack;

// Rewrites a driver's days since so many days ago. Days a statement paid stay.
export async function countDays(
  tx: Tx,
  driverId: string,
  asked: number,
  retentionDays: number,
  now = new Date(),
) {
  const daysBack = reach(asked, retentionDays);
  const crew = (await termsFor(tx, [driverId])).get(driverId);
  if (!crew || daysBack < 1) return;
  // One count of a driver at a time.
  await tx.execute(sql`select pg_advisory_xact_lock(${tenantLockPart(`${PER_DIEM_JOB}:${driverId}`)})`);
  const zone = await payZoneOf(tx, driverId);
  const first = localDay(new Date(now.getTime() - daysBack * DAY_MS), zone);
  const since = new Date(midnight(first, zone, -LEAD));
  // Trips from before too: one that ended then may be why the driver is out.
  const trips = await crewTrips(tx, driverId, new Date(since.getTime() - MAX_DAYS_BACK * DAY_MS), now);
  const { homes, terms } = crew;
  const { seen, doubts } = homes.length
    ? await seenOf(tx, driverId, trips, { places: homes, miles: terms.homeMiles }, since, now, zone)
    : { seen: [], doubts: [] };
  const days = awayDays({
    seen,
    doubts,
    homes,
    homeMiles: terms.homeMiles,
    trips,
    zone,
    since: since.getTime(),
    now: now.getTime(),
  }).filter((d) => d.day >= first);
  await writeDays(tx, driverId, crew.classification, first, days, now);
  // With no home place nothing can be counted.
  const last = nextDay(localDay(now, zone), -1);
  if (homes.length) await markCounted(tx, driverId, { from: first, to: last });
}

const unpaid = sql`(${driverAwayDay.settledMethod} is null or ${driverAwayDay.settledMethod} = 'none')`;

async function writeDays(
  tx: Tx,
  driverId: string,
  classification: string,
  first: string,
  days: AwayDay[],
  now: Date,
) {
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
      .values({ driverId, day: d.day, classification, ...row })
      .onConflictDoUpdate({
        target: [driverAwayDay.driverId, driverAwayDay.day],
        set: row,
        setWhere: unpaid,
      });
  }
}

// Before a statement is started or approved, so that it has the days up to now.
export async function countNow(db: Db, driverId: string, retentionDays: number) {
  if (await perDiemOn(db))
    await db.transaction((tx) => countDays(tx, driverId, MAX_DAYS_BACK, retentionDays));
}

// The hourly queueing, for the compliance scan.
export async function queuePerDiemIfOn(db: Db, now: Date) {
  if (!(await perDiemOn(db))) return;
  await queuePerDiemCount(db, hourIn(now, await fleetZone(db)) === FULL_AT_HOUR ? { full: true } : {});
}

export async function runCount(db: Db, payload: CountPayload, retentionDays: number, now = new Date()) {
  if (!(await perDiemOn(db))) return;
  const daysBack = payload.full ? MAX_DAYS_BACK : LAST_WEEK;
  const since = new Date(now.getTime() - (daysBack + LEAD) * DAY_MS);
  // Everyone who works here, for a day at home is counted too; of the others
  // those with a trip or a seat since then, or days already kept.
  const crew = await db
    .select({ id: driver.id })
    .from(driver)
    .where(
      and(
        payload.after ? gt(driver.id, payload.after) : undefined,
        sql`(${driver.archivedAt} is null or exists (select 1 from ${truckSeat} s where s.driver_id = ${driver}.id
              and (s.unseated_at is null or s.unseated_at > ${since.toISOString()}::timestamptz))
          or exists (select 1 from ${trip} t where (t.driver_id = ${driver}.id or t.co_driver_id = ${driver}.id
                or t.id in (select p.trip_id from trip_plan_driver p where p.driver_id = ${driver}.id))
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
      await db.transaction((tx) => countDays(tx, d.id, daysBack, retentionDays, now));
    } catch (err) {
      // One driver's trouble holds nobody else up; the run is tried again.
      console.error(`${PER_DIEM_JOB}: driver ${d.id}:`, err);
      failed = err;
    }
  }
  if (crew.length === PER_RUN) await queuePerDiemCount(db, { ...payload, after: crew.at(-1)?.id as string });
  if (failed) throw new RetryableJobError(failed instanceof Error ? failed.message : String(failed));
}

export function perDiemCountHandler(db: Db, retentionDays: number): JobHandler {
  return {
    kind: PER_DIEM_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    run: (payload) => runCount(db, payload as CountPayload, retentionDays),
  };
}
