import { inArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driver, driverHours, SERVICE_STOP_KINDS } from "../db/schema/index.js";
import { type Start, soonest } from "../hos/soonest.js";
import { FEDERAL, planTrip } from "../hos/trip.js";
import { Problem } from "../http/problems.js";
import { haversineMiles } from "../ifta/distance.js";
import { latestOnTrip } from "../positions/store.js";
import { alongLeg } from "../routing/route.js";
import { METERS_PER_MILE } from "../routing/router.js";
import { routesOf } from "../routing/store.js";
import { currentTenantId } from "../tenancy/context.js";
import { tenantTunables } from "../tenancy/settings.js";
import { findTrips, type TripRecord, type TripStopRecord } from "../trips/store.js";

// Which trips can't get there on time: by their drivers' hours, as entered, or,
// where those aren't known, by what even a fully rested driver could do. That
// second one says only what is certain (docs/design/certainly-late.md): a trip
// merely likely to be late is not listed. A plan takes some
// twenty queries, and the list and its counts are asked for all day by everyone
// signed in, so plans are shared: an answer is kept while what it was worked
// out from is the same, renewed behind the scenes once it is ten minutes old,
// and worked out once however many ask. Few run at a time in the process, and
// a caller waits for them only so long: a trip not planned yet is left out
// until it is.

export type Shortfall = {
  // plan: by the hours entered. best_case: whatever the hours are.
  basis: "plan" | "best_case";
  // Worked out from where the truck was last seen.
  seen: boolean;
  stopId: string;
  lateBy: number;
  // The longest rest the plan needs before that stop; null: the miles alone
  // take too long.
  rest: "break" | "split_rest" | "rest" | "recap" | "restart" | null;
  // Splitting the sleeper berth would make every appointment.
  splitHelps: boolean;
};
export type HoursTrip = {
  id: string;
  updatedAt: Date;
  driverIds: string[];
  truckId: string | null;
  stops: TripStopRecord[];
};

// How long an answer is given without renewing it, up to a fifth more so that
// a fleet's don't all fall due together, and how long it is given at all.
const FRESH_MS = 10 * 60_000;
const KEEP_MS = 30 * 60_000;
const MAX_KEPT = 20_000;
const AT_ONCE = 3;
const WAIT_MS = 1_500;

type Kept = { seen: string; at: number; fresh: number; answer: Shortfall | null };
const kept = new Map<string, Kept>();
const working = new Map<string, Promise<Shortfall | null>>();

export const forgetPlans = () => kept.clear();

let running = 0;
const queue: Array<() => void> = [];
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= AT_ONCE) await new Promise<void>((go) => queue.push(go));
  else running += 1;
  try {
    return await work();
  } finally {
    // The place passes to the next in line, or is given up.
    const next = queue.shift();
    if (next) next();
    else running -= 1;
  }
}

const RESTS = ["break", "split_rest", "rest", "recap", "restart"] as const;

async function shortfallOf(
  db: Pick<Tx, "select" | "execute">,
  tripId: string,
  now: Date,
  entered: boolean,
): Promise<Shortfall | null> {
  const [row] = await findTrips(db, [tripId]);
  if (!row) return null;
  const planned = entered ? await plannedShortfall(db, row, now) : undefined;
  return planned === undefined ? certainShortfall(db, row, now) : planned;
}

// By the drivers' hours; undefined when they, or the miles, don't say.
async function plannedShortfall(
  db: Pick<Tx, "select" | "execute">,
  row: TripRecord,
  now: Date,
): Promise<Shortfall | null | undefined> {
  try {
    const planned = await planTrip(db, { trip: row }, { now, leave: false });
    if (planned.verdict === "on_time") return null;
    if (planned.verdict !== "late" || planned.crew.some((m) => m.assumed)) return undefined;
    const index = planned.result.stops.findIndex((s) => s.lateBy > 0);
    const stop = planned.refs[index];
    if (!stop) return undefined;
    const lateBy = planned.result.stops[index]?.lateBy ?? 0;
    const rests = planned.result.events.filter(
      (e) => e.stop <= index && (RESTS as readonly string[]).includes(e.type),
    );
    // Late even without stopping for hours: the miles are what it can't make.
    const rested = rests.reduce((sum, e) => sum + (e.to - e.from), 0);
    return {
      basis: "plan",
      seen: false,
      stopId: stop.id,
      lateBy,
      splitHelps: planned.suggestion !== null,
      rest: rested < lateBy ? null : (RESTS.findLast((r) => rests.some((e) => e.type === r)) ?? null),
    };
  } catch (err) {
    // The miles or the hours give no plan.
    if (err instanceof Problem) return undefined;
    throw err;
  }
}

// A truck this near a stop it reached is still there, and one this near its
// route is on it: farther off, only the straight line is certain.
const THERE_MILES = 2;
const ON_ROUTE_MILES = 1;

// The first stop even a fully rested driver would reach late, by what is known
// of where the truck is and the appointments as booked (src/hos/soonest.ts).
// Miles entered by hand are not looked at: they may be paid miles.
async function certainShortfall(
  db: Pick<Tx, "select" | "execute">,
  row: TripRecord,
  now: Date,
): Promise<Shortfall | null> {
  const live = row.stops.filter((s) => s.skippedAt === null);
  const last = live.findLastIndex((s) => s.actualArrival !== null || s.actualDeparture !== null);
  const reached = live[last];
  const ahead = live.slice(last + 1);
  const next = ahead[0];
  if (!next) return null;
  const legs = new Map(
    ((await routesOf(db, [row], { lines: true, seen: [row] })).get(row.id) ?? []).map((l) => [l.stopId, l]),
  );
  const opensOf = (s: TripStopRecord) =>
    SERVICE_STOP_KINDS.includes(s.type) && !s.unscheduled ? (s.plannedStart?.getTime() ?? null) : null;

  const starts: Start[] = [];
  const fix = (await latestOnTrip(db, row))?.position;
  const fixAt = fix ? Math.min(fix.recordedAt.getTime(), now.getTime()) : 0;
  const left = (reached?.actualDeparture ?? reached?.actualArrival)?.getTime();
  const byFix = !!fix && (left === undefined || fixAt >= left);
  if (byFix) {
    const leg = legs.get(next.id);
    const along = leg ? alongLeg(leg, fix) : null;
    starts.push({
      at: fix,
      time: fixAt,
      miles: along && along.off <= ON_ROUTE_MILES ? along.miles : null,
      offBy: (fix.accuracyMeters ?? 0) / METERS_PER_MILE,
    });
  }
  if (reached && left !== undefined) {
    const at = reached.directions.at;
    const miles = legs.get(next.id)?.miles ?? null;
    // Its departure may only be missing, so it counts from its arrival, or its
    // appointment when it came early, unless the truck was since seen elsewhere.
    const opens = reached.actualDeparture ? null : opensOf(reached);
    const there = byFix && at !== null && haversineMiles(fix.lat, fix.lng, at.lat, at.lng) <= THERE_MILES;
    if (!byFix) starts.push({ at, time: Math.max(left, opens ?? left), miles });
    else if (there && opens !== null) starts.push({ at, time: opens, miles });
  }

  const arrivals = soonest(
    starts,
    ahead.map((s) => ({
      at: s.directions.at,
      miles: legs.get(s.id)?.miles ?? null,
      opens: opensOf(s),
    })),
    // Rests are the federal rules' of the lower 48 states; others let a driver go on for longer.
    { rests: row.coDriverId === null && live.every((s) => FEDERAL.has(s.place.state.toUpperCase())) },
  );
  const { runningLateMinutes } = await tenantTunables(db);
  for (const [i, s] of ahead.entries()) {
    const due = s.unscheduled ? null : (s.plannedEnd ?? s.plannedStart);
    if (!due) continue;
    const lateBy = (arrivals[i] as number) - due.getTime();
    if (lateBy < runningLateMinutes * 60_000) continue;
    return { basis: "best_case", seen: byFix, stopId: s.id, lateBy, rest: null, splitHelps: false };
  }
  return null;
}

function planOnce(
  db: Pick<Tx, "select" | "execute">,
  key: string,
  seen: string,
  tripId: string,
  entered: boolean,
) {
  const name = `${key} ${seen}`;
  const already = working.get(name);
  if (already) return already;
  const job = inTurn(async () => {
    // Planned as of its turn, which may come well after it was asked for.
    const at = Date.now();
    const answer = await shortfallOf(db, tripId, new Date(at), entered);
    kept.delete(key);
    kept.set(key, { seen, at, fresh: at + FRESH_MS * (1 + Math.random() / 5), answer });
    for (const oldest of kept.keys()) {
      if (kept.size <= MAX_KEPT) break;
      kept.delete(oldest);
    }
    return answer;
  }).finally(() => working.delete(name));
  working.set(name, job);
  return job;
}

// By trip id, only the trips that fall short.
export async function hoursShortfalls(
  db: Pick<Tx, "select" | "execute">,
  trips: HoursTrip[],
  now: Date,
  options: { waitMs?: number } = {},
): Promise<Map<string, Shortfall>> {
  const out = new Map<string, Shortfall>();
  // The hours that count for each driver, by id only: whether they are still
  // usable is the plan's to say, and working it out for a whole fleet is slow.
  const ids = [...new Set(trips.flatMap((t) => t.driverIds))];
  const entered = new Map(
    ids.length
      ? (
          await db
            .select({
              id: driver.id,
              entry: sql<string | null>`(select h.id from ${driverHours} h where h.driver_id = ${driver}.id
                order by h.as_of desc, h.id desc limit 1)`,
            })
            .from(driver)
            .where(inArray(driver.id, ids))
        ).map((r) => [r.id, r.entry])
      : [],
  );
  const waiting: Array<Promise<void>> = [];
  for (const t of trips) {
    const crew = t.driverIds.map((id) => entered.get(id));
    if (!t.stops.some((s) => !s.actualArrival && !s.skippedAt && s.plannedStart)) continue;
    const key = `${currentTenantId()}:${t.id}`;
    const seen = JSON.stringify([
      t.updatedAt,
      t.truckId,
      crew,
      t.stops.map((s) => [
        s.id,
        s.place.id,
        s.plannedStart,
        s.plannedEnd,
        s.actualArrival,
        s.actualDeparture,
        s.skippedAt,
        s.eta,
      ]),
    ]);
    const had = kept.get(key);
    const usable = had?.seen === seen && now.getTime() - had.at < KEEP_MS ? had : undefined;
    if (usable?.answer) out.set(t.id, usable.answer);
    if (usable && now.getTime() < usable.fresh) continue;
    const job = planOnce(db, key, seen, t.id, crew.length > 0 && crew.every(Boolean));
    if (usable) job.catch(() => {});
    else
      waiting.push(
        job.then((answer) => {
          if (answer) out.set(t.id, answer);
        }),
      );
  }
  if (waiting.length) {
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((done) => {
      timer = setTimeout(done, options.waitMs ?? WAIT_MS);
    });
    try {
      await Promise.race([Promise.all(waiting), enough]);
    } finally {
      clearTimeout(timer);
      // Those still in line go on for the next caller; their failures are theirs.
      for (const w of waiting) w.catch(() => {});
    }
  }
  // What is still in line must not change an answer already given.
  return new Map(out);
}
