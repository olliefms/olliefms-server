import { inArray, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { driver, driverHours } from "../db/schema/index.js";
import { withoutQueryTimeLimit } from "../db/timeLimit.js";
import { planTrip } from "../hos/trip.js";
import { Problem } from "../http/problems.js";
import { currentTenantId } from "../tenancy/context.js";
import { findTrips, type TripStopRecord } from "../trips/store.js";

// Which trips their drivers' hours can't get there on time. A plan takes some
// twenty queries, and the list and its counts are asked for all day by everyone
// signed in, so plans are shared: an answer is kept while what it was worked
// out from is the same, renewed behind the scenes once it is ten minutes old,
// and worked out once however many ask. Few run at a time in the process, and
// a caller waits for them only so long: a trip not planned yet is left out
// until it is.

export type Shortfall = {
  stopId: string;
  lateBy: number;
  // The longest rest the plan needs before that stop; null: the miles alone
  // take too long.
  rest: "break" | "split_rest" | "rest" | "recap" | "restart" | null;
  // Splitting the sleeper berth would make every appointment.
  splitHelps: boolean;
  // A driver's hours were carried on from what the truck was seen to do.
  estimated: boolean;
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
      splitHelps: planned.suggestion !== null,
      estimated: planned.crew.some((m) => Boolean(m.hours?.estimate)),
      rest: rested < lateBy ? null : (RESTS.findLast((r) => rests.some((e) => e.type === r)) ?? null),
    };
  } catch (err) {
    // The miles or the hours give no plan: nothing to say.
    if (err instanceof Problem) return null;
    throw err;
  }
}

function planOnce(db: Pick<Tx, "select" | "execute">, key: string, seen: string, tripId: string) {
  const name = `${key} ${seen}`;
  const already = working.get(name);
  if (already) return already;
  // Shared with requests that are no list, so without a list's time limit.
  const job = withoutQueryTimeLimit(() =>
    inTurn(async () => {
      // Planned as of its turn, which may come well after it was asked for.
      const at = Date.now();
      const answer = await shortfallOf(db, tripId, new Date(at));
      kept.delete(key);
      kept.set(key, { seen, at, fresh: at + FRESH_MS * (1 + Math.random() / 5), answer });
      for (const oldest of kept.keys()) {
        if (kept.size <= MAX_KEPT) break;
        kept.delete(oldest);
      }
      return answer;
    }),
  ).finally(() => working.delete(name));
  working.set(name, job);
  return job;
}

// By trip id, only the trips that fall short. A trip with a driver whose hours
// were never entered, or are no use any more, says nothing.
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
    if (!crew.length || crew.some((entry) => !entry)) continue;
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
        s.grace.minutes,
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
    const job = planOnce(db, key, seen, t.id);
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
