import { eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { setTenantSetting, tenantSetting } from "../db/schema/index.js";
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
  trucksInRange,
} from "./store.js";

// Works out the GPS days of unfiled quarters again after the bundled state
// lines change (decision BL5, docs/design/ifta-border-lines.md). A filed
// quarter's days are the records behind its return, so they stay as they are
// until someone asks for a recompute.
//
// Where it has got to is a tenant setting written in the transaction of the
// days it covers, and the version is recorded as done only at the end: a run
// that fails or is lost is taken up again from there by the next one.

const DAY_MS = 86_400_000;
// The current quarter and the year before it.
const QUARTERS = 5;
// Days in one transaction, and how long one run goes on before it lets the
// other jobs of the lane have a turn.
const CHUNK = 10;
const RUN_MS = 20_000;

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
  if (!(await redoDue(tx))) {
    // The miles about to be worked out for the first time use these lines.
    await setTenantSetting(tx, BOUNDARIES_KEY, BOUNDARIES_VERSION);
    return false;
  }
  if (!(await currentRedo(tx))) {
    const redo: Redo = {
      version: BOUNDARIES_VERSION,
      quarters: await unfiledQuarters(tx, zone, now),
      after: null,
    };
    await setTenantSetting(tx, REDO_KEY, redo);
  }
  return true;
}

// Goes on with the redo for a while; true when more is left.
export async function runRedo(db: Db, zone: string, now: Date): Promise<boolean> {
  const stopAt = Date.now() + RUN_MS;
  for (;;) {
    const at = await currentRedo(db);
    if (!at || !(await redoDue(db))) return false;
    const [name] = at.quarters;
    if (name === undefined) {
      await db.transaction(async (tx) => {
        await setTenantSetting(tx, BOUNDARIES_KEY, BOUNDARIES_VERSION);
        await tx.delete(tenantSetting).where(eq(tenantSetting.key, REDO_KEY));
      });
      return false;
    }
    const { from, to: end } = quarterDays(parseQuarter(name) as Quarter);
    const today = localDay(now, zone);
    const to = end < today ? end : today;
    const { after } = at;
    const trucks = (
      await trucksInRange(
        db,
        new Date(Date.parse(`${from}T00:00:00Z`) - 2 * DAY_MS),
        new Date(Date.parse(`${to}T00:00:00Z`) + 2 * DAY_MS),
        from,
        to,
      )
    )
      .filter((id) => after === null || id > after)
      .sort();
    const nextQuarter: Redo = { ...at, quarters: at.quarters.slice(1), after: null };
    let filed = false;
    for (const truckId of trucks) {
      const days = daysFrom(from, to);
      for (let i = 0; i < days.length && !filed; i += CHUNK) {
        const chunk = days.slice(i, i + CHUNK);
        filed = await db.transaction(async (tx) => {
          // A filing holds this lock shared while it freezes its figures, so
          // the quarter can't be filed between this look and the commit.
          await lockForTenant(tx, IFTA_DISTANCE_LOCK);
          if ((await filings(tx, name)).length) return true;
          await rewriteDays(tx, zone, truckId, chunk[0] as string, chunk.at(-1) as string);
          if (i + CHUNK >= days.length) await setTenantSetting(tx, REDO_KEY, { ...at, after: truckId });
          return false;
        });
      }
      if (filed) break;
      if (Date.now() >= stopAt) return true;
    }
    await setTenantSetting(db, REDO_KEY, nextQuarter);
  }
}
