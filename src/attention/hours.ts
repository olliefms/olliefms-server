import type { Tx } from "../db/client.js";
import { hoursNow } from "../hos/store.js";
import { planTrip } from "../hos/trip.js";
import { Problem } from "../http/problems.js";
import { currentTenantId } from "../tenancy/context.js";
import { findTrips, type TripStopRecord } from "../trips/store.js";

// Which trips their drivers' hours can't get there on time. A plan takes a
// dozen queries, and the list and its counts are asked for all day by everyone
// signed in, so a trip's answer is kept a few minutes while nothing it was
// worked out from is seen to change.

export type Shortfall = {
  stopId: string;
  lateBy: number;
  // The longest rest the plan needs before that stop; null: the miles alone
  // take too long.
  rest: "break" | "rest" | "recap" | "restart" | null;
};
export type HoursTrip = {
  id: string;
  updatedAt: Date;
  driverIds: string[];
  truckId: string | null;
  stops: TripStopRecord[];
};

const KEEP_MS = 3 * 60_000;
const MAX_KEPT = 5_000;
const AT_ONCE = 4;
const kept = new Map<string, { at: number; seen: string; answer: Shortfall | null }>();

export const forgetPlans = () => kept.clear();

const RESTS = ["break", "rest", "recap", "restart"] as const;

async function shortfallOf(
  db: Pick<Tx, "select" | "execute">,
  tripId: string,
  now: Date,
): Promise<Shortfall | null> {
  const [row] = await findTrips(db, [tripId]);
  if (!row) return null;
  try {
    const planned = await planTrip(db, { trip: row }, { now, leave: false });
    if (planned.verdict !== "late" || planned.crew.some((m) => m.assumed)) return null;
    const index = planned.result.stops.findIndex((s) => s.lateBy > 0);
    const stop = planned.refs[index];
    if (!stop) return null;
    const lateBy = planned.result.stops[index]?.lateBy ?? 0;
    const rests = planned.result.events.filter(
      (e) => e.stop <= index && (RESTS as readonly string[]).includes(e.type),
    );
    // Late even without stopping for hours: the miles are what it can't make.
    const rested = rests.reduce((sum, e) => sum + (e.to - e.from), 0);
    return {
      stopId: stop.id,
      lateBy,
      rest: rested < lateBy ? null : (RESTS.findLast((r) => rests.some((e) => e.type === r)) ?? null),
    };
  } catch (err) {
    // The miles or the hours give no plan: nothing to say.
    if (err instanceof Problem) return null;
    throw err;
  }
}

// By trip id, only the trips that fall short. Trips whose every driver has
// usable hours are planned; the rest say nothing.
export async function hoursShortfalls(
  db: Pick<Tx, "select" | "execute">,
  trips: HoursTrip[],
  now: Date,
): Promise<Map<string, Shortfall>> {
  const out = new Map<string, Shortfall>();
  const hours = new Map(
    (await hoursNow(db, [...new Set(trips.flatMap((t) => t.driverIds))], now.getTime())).map((h) => [
      h.driver.id,
      h,
    ]),
  );
  const asked: Array<{ key: string; seen: string; trip: HoursTrip }> = [];
  for (const t of trips) {
    const crew = t.driverIds.map((id) => hours.get(id));
    if (!crew.length || crew.some((h) => !h?.projection.usable)) continue;
    if (!t.stops.some((s) => !s.actualArrival && !s.skippedAt && s.plannedStart)) continue;
    const key = `${currentTenantId()}:${t.id}`;
    const seen = JSON.stringify([
      t.updatedAt,
      t.truckId,
      crew.map((h) => h?.statement?.id),
      t.stops.map((s) => [
        s.id,
        s.place.id,
        s.plannedStart,
        s.plannedEnd,
        s.actualArrival,
        s.actualDeparture,
      ]),
      t.stops.map((s) => [s.skippedAt, s.eta]),
    ]);
    const had = kept.get(key);
    if (had && had.seen === seen && now.getTime() - had.at < KEEP_MS && now.getTime() >= had.at) {
      if (had.answer) out.set(t.id, had.answer);
    } else asked.push({ key, seen, trip: t });
  }
  const next = async () => {
    for (let job = asked.pop(); job; job = asked.pop()) {
      const answer = await shortfallOf(db, job.trip.id, now);
      kept.delete(job.key);
      kept.set(job.key, { at: now.getTime(), seen: job.seen, answer });
      if (answer) out.set(job.trip.id, answer);
    }
  };
  await Promise.all(Array.from({ length: AT_ONCE }, next));
  for (const key of kept.keys()) {
    if (kept.size <= MAX_KEPT) break;
    kept.delete(key);
  }
  return out;
}
