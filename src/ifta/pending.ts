import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { getTenantSetting, job } from "../db/schema/index.js";
import { BOUNDARIES_VERSION } from "./boundaries.data.js";
import { type Quarter, quarterDays, quarterName } from "./store.js";

// What the ifta.distance job still has to do to a quarter's GPS days: a
// return is not filed, and says so, while its miles are about to move.

export const IFTA_DISTANCE_JOB = "ifta.distance";
export const CURSOR_KEY = "ifta.distance.cursor";
// The boundaries the tenant's unfiled quarters were last worked out with, all
// of them: set only when a redo (src/ifta/redo.ts) is finished.
export const BOUNDARIES_KEY = "ifta.distance.boundaries";
// Where a redo has got to.
export const REDO_KEY = "ifta.distance.redo";

// How long after it was queued a recompute or a slice of work that failed is
// still tried again (by the hourly plan) and waited for.
export const RETRY_FAILED_MS = 86_400_000;

export type Redo = {
  // Tells one redo from another at the same place.
  id: string;
  version: string;
  // The quarters left, the one being done first.
  quarters: string[];
  // The last truck done in it, trucks going in id order.
  after: string | null;
  // The truck after it, when it keeps failing, and how often it did.
  failing?: { truckId: string; times: number };
};

// The redo under way for the bundled boundaries, if one is.
export async function currentRedo(tx: Tx | Db): Promise<Redo | null> {
  const redo = await getTenantSetting<Redo>(tx, REDO_KEY);
  return redo?.version === BOUNDARIES_VERSION ? redo : null;
}

// Whether GPS days were worked out with other boundaries than the bundled
// ones and not redone yet. A tenant whose miles were never worked out has none.
export async function redoDue(tx: Tx | Db): Promise<boolean> {
  return (
    (await getTenantSetting<string>(tx, BOUNDARIES_KEY)) !== BOUNDARIES_VERSION &&
    (await getTenantSetting<string>(tx, CURSOR_KEY)) !== null
  );
}

// Whether the quarter's days are waiting to be worked out again.
export async function recomputing(tx: Tx | Db, q: Quarter): Promise<boolean> {
  const { from, to } = quarterDays(q);
  const found = await tx.execute(sql`
    select 1 from ${job}
    where kind = ${IFTA_DISTANCE_JOB}
      and (status in ('queued', 'running')
        or (status = 'failed' and created_at > ${new Date(Date.now() - RETRY_FAILED_MS).toISOString()}::timestamptz))
      and (
      (payload->>'from' <= ${to} and payload->>'to' >= ${from})
      or exists (
        select 1 from jsonb_array_elements(coalesce(payload->'work', '[]'::jsonb)) w
        where w->>'from' <= ${to} and w->>'to' >= ${from}))
    limit 1`);
  if (found.rows.length) return true;
  if (!(await redoDue(tx))) return false;
  const redo = await currentRedo(tx);
  return redo === null || redo.quarters.includes(quarterName(q));
}
