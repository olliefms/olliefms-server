import type { Tx } from "../db/client.js";
import { type Start, soonest } from "../hos/soonest.js";
import { FEDERAL } from "../hos/trip.js";
import { jurisdictionAt } from "../ifta/jurisdictions.js";
import { latestOnTrips } from "../positions/store.js";
import { METERS_PER_MILE } from "../routing/router.js";
import type { TripStopRecord } from "../trips/store.js";

// The trips that are late whatever their drivers' hours are: even a fully
// rested one, from where the truck was last known to be, can't make a stop
// (docs/design/certainly-late.md). Only what is certain: a trip merely likely
// to be late says nothing here, and never may.

const MINUTE = 60_000;
// How many of the latest signs of where a truck is must all put it out of
// reach, so that one stray position doesn't.
const SIGNS = 3;

export type CertainTrip = {
  id: string;
  truckId: string | null;
  coDriverId: string | null;
  crewSince: Date;
  stops: TripStopRecord[];
};
// seen: it rests on the truck's positions.
export type Certainty = { stopId: string; lateBy: number; seen: boolean };

export async function certainlyLate(
  db: Pick<Tx, "execute">,
  trips: readonly CertainTrip[],
  now: Date,
  lateMinutes: number,
): Promise<Map<string, Certainty>> {
  const out = new Map<string, Certainty>();
  const fixes = await latestOnTrips(
    db,
    trips.filter((t) => t.truckId !== null).map((t) => t.id),
    SIGNS,
  );
  for (const t of trips) {
    const found = certaintyOf(t, fixes.get(t.id) ?? [], now, lateMinutes);
    if (found) out.set(t.id, found);
  }
  return out;
}

type Fix = { lat: number; lng: number; accuracyMeters: number | null; recordedAt: Date };

export function certaintyOf(
  t: CertainTrip,
  fixes: readonly Fix[],
  now: Date,
  lateMinutes: number,
): Certainty | null {
  const live = t.stops.filter((s) => s.skippedAt === null);
  const last = live.findLastIndex((s) => s.actualArrival !== null || s.actualDeparture !== null);
  const reached = live[last];
  const ahead = live.slice(last + 1);
  const states = new Set(live.map((s) => s.place.state.toUpperCase()));
  // Within one state its own rules may let a driver go on for longer, and
  // outside the lower 48 others do.
  const federal = (all: ReadonlySet<string>) => all.size > 1 && [...all].every((s) => FEDERAL.has(s));
  const alone = t.coDriverId === null;

  const signs: Array<Start & { fix: boolean }> = [];
  // Its departure may only be missing, so it counts from its arrival.
  const left = (reached?.actualDeparture ?? reached?.actualArrival)?.getTime();
  if (reached && left !== undefined) {
    signs.push({
      at: reached.directions.at,
      time: left,
      offBy: 0,
      // Someone else may have driven since.
      rests: alone && federal(states) && t.crewSince.getTime() <= left,
      fix: false,
    });
  }
  for (const f of fixes) {
    const time = Math.min(f.recordedAt.getTime(), now.getTime());
    if (left !== undefined && time < left) continue;
    const where = alone ? jurisdictionAt(f.lat, f.lng) : null;
    signs.push({
      at: f,
      time,
      offBy: (f.accuracyMeters ?? 0) / METERS_PER_MILE,
      rests: where !== null && federal(new Set([...states, where])),
      fix: true,
    });
  }
  const latest = signs.sort((a, b) => b.time - a.time).slice(0, SIGNS);
  if (!latest.length) return null;
  const places = ahead.map((s) => s.directions.at);
  const arrivals = latest.map((s) => soonest(s, places));
  for (const [i, s] of ahead.entries()) {
    const due = s.unscheduled ? null : (s.plannedEnd ?? s.plannedStart);
    if (!due) continue;
    const lateBy = Math.min(...arrivals.map((a) => a[i] as number)) - due.getTime();
    if (lateBy >= lateMinutes * MINUTE) return { stopId: s.id, lateBy, seen: latest.some((x) => x.fix) };
  }
  return null;
}
