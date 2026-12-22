import { and, eq, gt, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { getTenantSetting, iftaProfile, job, setTenantSetting } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { localDay } from "./distance.js";
import { CURSOR_KEY, IFTA_DISTANCE_JOB, RETRY_FAILED_MS } from "./pending.js";
import { runRedo, startRedo } from "./redo.js";
import { daysFrom, fixAfter, rewriteDays, touchedTrucks, trucksInRange } from "./store.js";

// The ifta.distance job (decisions IF4, IF5): turns a tenant's truck positions
// into GPS days. It runs as its tenant, and every day it touches is rewritten
// whole, so it is safe to repeat. One job kind, four payloads:
//
// - {} (hourly, queued by the compliance scan for each tenant with an IFTA
//   profile) plans: it follows a cursor over positions' received_at, and for
//   each truck that received positions since the last run (less a margin, for
//   writes that committed late) lists the days those positions were taken on,
//   through the day of the truck's next fix after them (a stretch belongs to
//   the day of its later fix). It saves the cursor and queues the work in one
//   transaction, so a crash loses nothing. When the bundled
//   state lines changed, it also starts or takes up the redo.
// - {from, to, truckId?} (POST /v1/ifta/distance/recompute) plans a range.
// - {work} rewrites a bounded slice of the planned days and queues the rest,
//   so no run holds the shared default lane, or outlives its lease, for long.
// - {redo} goes on with the redo of unfiled quarters (src/ifta/redo.ts).
//
// Positions taken more than MAX_RECOMPUTE_DAYS ago are left to an explicit
// recompute: a device whose clock jumped back years must not rewrite a
// truck's whole history every hour.

const REDO_JOB = `${IFTA_DISTANCE_JOB}.redo`;
const MARGIN_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
// Days rewritten in one transaction, and transactions in one run.
const CHUNK = 31;
const CHUNKS_PER_RUN = 6;
export const MAX_RECOMPUTE_DAYS = 400;
// Recomputes a tenant may have waiting or running at once.
export const MAX_QUEUED_RECOMPUTES = 10;

export type Work = { truckId: string; from: string; to: string };
export type DistancePayload = { from?: string; to?: string; truckId?: string; work?: Work[]; redo?: true };

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export const queueIftaDistance = (tx: Tx | Db, payload?: DistancePayload) =>
  enqueue(tx, {
    kind: IFTA_DISTANCE_JOB,
    // Only the hourly plan and the redo are deduplicated: a recompute or a
    // slice of work is never swallowed by another.
    ...(payload ? { payload } : { dedupeKey: IFTA_DISTANCE_JOB }),
    ...(payload?.redo ? { dedupeKey: REDO_JOB } : {}),
    maxAttempts: 5,
  });

// The recomputes this tenant has waiting or running, against MAX_QUEUED_RECOMPUTES.
export async function queuedRecomputes(tx: Tx | Db): Promise<number> {
  const [r] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(job)
    .where(
      and(
        eq(job.kind, IFTA_DISTANCE_JOB),
        inArray(job.status, ["queued", "running"]),
        sql`(${job.payload} ? 'from' or ${job.payload} ? 'work')`,
      ),
    );
  return r?.n ?? 0;
}

// The hourly queueing, for the compliance scan: only a tenant that reports IFTA.
export async function queueIftaDistanceIfOn(db: Db) {
  const [on] = await db.select({ id: iftaProfile.id }).from(iftaProfile).limit(1);
  if (on) await queueIftaDistance(db);
}

async function plan(db: Db, payload: DistancePayload, zone: string, now: Date): Promise<Work[]> {
  if (payload.from && payload.to) {
    const { from, to } = payload;
    const trucks = payload.truckId
      ? [payload.truckId]
      : await trucksInRange(
          db,
          new Date(Date.parse(`${from}T00:00:00Z`) - 2 * DAY_MS),
          new Date(Date.parse(`${to}T00:00:00Z`) + 2 * DAY_MS),
          from,
          to,
        );
    return trucks.map((truckId) => ({ truckId, from, to }));
  }
  const cursor = await getTenantSetting<string>(db, CURSOR_KEY);
  const floor = new Date(now.getTime() - MAX_RECOMPUTE_DAYS * DAY_MS);
  const since = cursor ? new Date(Date.parse(cursor) - MARGIN_MS) : floor;
  const work: Work[] = [];
  for (const t of await touchedTrucks(db, since)) {
    if (!t.truckId || t.last < floor) continue;
    const first = t.first < floor ? floor : t.first;
    const next = await fixAfter(db, t.truckId, t.last);
    const from = localDay(first, zone);
    const to = localDay(next ?? new Date(t.last.getTime() + DAY_MS), zone);
    work.push({ truckId: t.truckId, from, to: to < from ? from : to });
  }
  return work;
}

// Rewrites up to CHUNKS_PER_RUN chunks of work; returns what is left.
async function slice(db: Db, zone: string, work: Work[]): Promise<{ written: number; left: Work[] }> {
  const left = [...work];
  let written = 0;
  for (let n = 0; n < CHUNKS_PER_RUN && left.length; n++) {
    const w = left[0] as Work;
    const end = daysFrom(w.from, w.to).slice(0, CHUNK).at(-1) as string;
    written += await db.transaction((tx) => rewriteDays(tx, zone, w.truckId, w.from, end));
    if (end >= w.to) left.shift();
    else left[0] = { ...w, from: addDays(end, 1) };
  }
  return { written, left };
}

// Puts recomputes and slices of work that were given up on back in the queue,
// for a day after they were queued: the cursor has moved past their days, so
// nothing else would work them out.
async function retryFailed(tx: Tx, now: Date) {
  await tx
    .update(job)
    .set({ status: "queued", attempts: 0, runAfter: now })
    .where(
      and(
        eq(job.kind, IFTA_DISTANCE_JOB),
        eq(job.status, "failed"),
        gt(job.createdAt, new Date(now.getTime() - RETRY_FAILED_MS)),
        sql`(${job.payload} ? 'from' or ${job.payload} ? 'work')`,
      ),
    );
}

// Runs one job. With `all`, keeps going until the work is done instead of
// queueing the rest (for tests and scripts). Returns the days written.
export async function runDistance(
  db: Db,
  payload: DistancePayload,
  now = new Date(),
  all = false,
): Promise<number> {
  const zone = await fleetZone(db);
  if (payload.redo) {
    let more = await runRedo(db, zone, now);
    while (all && more) more = await runRedo(db, zone, now);
    if (more) await queueIftaDistance(db, { redo: true });
    return 0;
  }
  let work = payload.work;
  if (!work) {
    work = await plan(db, payload, zone, now);
    if (!payload.from) {
      // The cursor and the planned work commit together.
      const planned = work;
      const redo = await db.transaction(async (tx) => {
        await retryFailed(tx, now);
        // Before the cursor is set: without one there is nothing to redo.
        const redo = await startRedo(tx, zone, now);
        if (redo && !all) await queueIftaDistance(tx, { redo: true });
        await setTenantSetting(tx, CURSOR_KEY, now.toISOString());
        if (planned.length && !all) await queueIftaDistance(tx, { work: planned });
        return redo;
      });
      if (!all) return 0;
      if (redo) await runDistance(db, { redo: true }, now, true);
    }
  }
  let written = 0;
  do {
    const r = await slice(db, zone, work);
    written += r.written;
    work = r.left;
  } while (all && work.length);
  if (work.length) await queueIftaDistance(db, { work });
  return written;
}

export function iftaDistanceHandler(db: Db): JobHandler {
  return {
    kind: IFTA_DISTANCE_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    async run(payload) {
      try {
        await runDistance(db, payload as DistancePayload);
      } catch (err) {
        // Every payload is safe to repeat, and giving up at once would leave
        // days worked out half: a dropped connection is worth another try.
        // The runner logs only what it gives up on at once, and the driver's
        // error, which says why, is the cause of the query's.
        console.error("ifta.distance:", err);
        const cause = err instanceof Error && err.cause instanceof Error ? `${err.cause.message}: ` : "";
        throw new RetryableJobError(`${cause}${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
