import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { asc, eq, gt } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { setTenantSetting, tenantSetting, truck } from "../db/schema/index.js";
import { BOUNDARIES_VERSION } from "./boundaries.data.js";
import { localDay } from "./distance.js";
import { previous } from "./due.js";
import { BOUNDARIES_KEY, currentRedo, REDO_KEY, type Redo, redoDue } from "./pending.js";
import { filings } from "./returns.js";
import {
  daysFrom,
  IFTA_DISTANCE_LOCK,
  parseQuarter,
  type Quarter,
  quarterDays,
  quarterName,
  quarterOf,
  rewriteDays,
} from "./store.js";

// Works out the GPS days of unfiled quarters again after the bundled state
// lines change (decision BL5, docs/design/ifta-border-lines.md). A filed
// quarter's days are the records behind its return, so they stay as they are
// until someone asks for a recompute.
//
// Where it has got to is a tenant setting written in the transaction of the
// days it covers, and the version is recorded as done only at the end: a run
// that fails or is lost is taken up again from there by the next one.

// The current quarter and the year before it.
const QUARTERS = 5;
// Days in one transaction, and how long one run goes on before it lets the
// other jobs of the lane have a turn.
const CHUNK = 10;
const RUN_MS = 20_000;
// Tries a truck gets before the redo goes on without it.
const MAX_FAILURES = 5;

// Last quarter first, as its return is the one being filed, then this one,
// then back.
async function unfiledQuarters(tx: Tx, zone: string, now: Date): Promise<string[]> {
  const list: Quarter[] = [quarterOf(localDay(now, zone))];
  while (list.length < QUARTERS) list.push(previous(list.at(-1) as Quarter));
  const [current, last, ...older] = list as [Quarter, Quarter, ...Quarter[]];
  const out: string[] = [];
  for (const q of [last, current, ...older].map(quarterName)) if (!(await filings(tx, q)).length) out.push(q);
  return out;
}

// For the hourly plan, in its transaction: starts a redo when one is due and
// not under way. True while there is one to do.
export async function startRedo(tx: Tx, zone: string, now: Date): Promise<boolean> {
  await lockForTenant(tx, IFTA_DISTANCE_LOCK);
  if (!(await redoDue(tx))) {
    // The miles about to be worked out for the first time use these lines.
    await setTenantSetting(tx, BOUNDARIES_KEY, BOUNDARIES_VERSION);
    return false;
  }
  if (!(await currentRedo(tx))) {
    const redo: Redo = {
      id: randomUUID(),
      version: BOUNDARIES_VERSION,
      quarters: await unfiledQuarters(tx, zone, now),
      after: null,
    };
    await setTenantSetting(tx, REDO_KEY, redo);
  }
  return true;
}

// Every step of a redo takes the lock and finds it where this run left it, or
// does nothing: null when another run (on another instance) has moved it.
async function step<T>(db: Db, at: Redo, work: (tx: Tx) => Promise<T>): Promise<T | null> {
  return db.transaction(async (tx) => {
    // A filing holds this lock shared while it freezes its figures, so a
    // quarter can't be filed between a look at its filings and the commit.
    await lockForTenant(tx, IFTA_DISTANCE_LOCK);
    if (!isDeepStrictEqual(await currentRedo(tx), at)) return null;
    return work(tx);
  });
}

// Works out one truck's days from..to again. "filed" when the quarter was
// filed meanwhile and is to be left alone.
async function redoTruck(db: Db, zone: string, at: Redo, quarter: string, truckId: string, days: string[]) {
  const { failing, ...rest } = at;
  const next: Redo = { ...rest, after: truckId };
  for (let i = 0; i < days.length; i += CHUNK) {
    const chunk = days.slice(i, i + CHUNK);
    const done = await step(db, at, async (tx) => {
      if ((await filings(tx, quarter)).length) return "filed" as const;
      await rewriteDays(tx, zone, truckId, chunk[0] as string, chunk.at(-1) as string);
      if (i + CHUNK >= days.length) await setTenantSetting(tx, REDO_KEY, next);
      return "ok" as const;
    });
    if (done !== "ok") return done;
  }
  return next;
}

// Goes on with the redo for a while; true when more is left for this run's
// successor, false when it is finished or another run has it in hand.
export async function runRedo(db: Db, zone: string, now: Date): Promise<boolean> {
  const stopAt = Date.now() + RUN_MS;
  const today = localDay(now, zone);
  let at = await currentRedo(db);
  while (at) {
    const here: Redo = at;
    const [name] = here.quarters;
    if (name === undefined) {
      await step(db, here, async (tx) => {
        await setTenantSetting(tx, BOUNDARIES_KEY, BOUNDARIES_VERSION);
        await tx.delete(tenantSetting).where(eq(tenantSetting.key, REDO_KEY));
      });
      return false;
    }
    const [next] = await db
      .select({ id: truck.id })
      .from(truck)
      .where(here.after === null ? undefined : gt(truck.id, here.after))
      .orderBy(asc(truck.id))
      .limit(1);
    const { failing, ...rest } = here;
    const quarterDone: Redo = { ...rest, quarters: here.quarters.slice(1), after: null };
    let to: Redo | "filed" | null = "filed";
    if (next && failing?.truckId === next.id && failing.times >= MAX_FAILURES) {
      // One truck must not hold up every other's miles, and filings, for ever.
      console.error(
        `ifta.distance: gave up redoing truck ${next.id} in ${name}: its days keep the old lines`,
      );
      to = await step(db, here, async (tx) => {
        const skipped: Redo = { ...rest, after: next.id };
        await setTenantSetting(tx, REDO_KEY, skipped);
        return skipped;
      });
    } else if (next) {
      const { from, to: end } = quarterDays(parseQuarter(name) as Quarter);
      try {
        to = await redoTruck(db, zone, here, name, next.id, daysFrom(from, end < today ? end : today));
      } catch (err) {
        const times = failing?.truckId === next.id ? failing.times + 1 : 1;
        // Not counted when the database is what failed: then this fails too.
        await step(db, here, (tx) =>
          setTenantSetting(tx, REDO_KEY, { ...rest, failing: { truckId: next.id, times } }),
        );
        throw err;
      }
    }
    if (to === "filed") {
      to = await step(db, here, async (tx) => {
        await setTenantSetting(tx, REDO_KEY, quarterDone);
        return quarterDone;
      });
    }
    if (to === null) return false;
    at = to;
    if (Date.now() >= stopAt) return true;
  }
  return false;
}
