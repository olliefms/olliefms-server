import type { Db, Tx } from "../db/client.js";
import { getTenantSetting, iftaProfile, setTenantSetting } from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { localDay } from "./distance.js";
import { daysFrom, rewriteDays, touchedTrucks, trucksInRange } from "./store.js";

// The ifta.distance job (decisions IF4, IF5): turns a tenant's truck positions
// into GPS days. Queued hourly for each tenant with an IFTA profile by the
// compliance scan, and by POST /v1/ifta/distance/recompute for a range. It
// runs as its tenant. Repeatable: every day it touches is rewritten whole.
//
// Hourly, it follows a cursor over positions' received_at: the trucks that
// received positions since the last run (less a margin, for writes that
// committed late) have the days those positions were taken on rewritten, and
// the day after each (whose first stretch starts from them).

export const IFTA_DISTANCE_JOB = "ifta.distance";
const CURSOR_KEY = "ifta.distance.cursor";
const MARGIN_MS = 15 * 60_000;
const DAY_MS = 86_400_000;
// Days rewritten in one transaction.
const CHUNK = 31;
export const MAX_RECOMPUTE_DAYS = 400;

export type DistancePayload = { from?: string; to?: string; truckId?: string };

export const queueIftaDistance = (tx: Tx | Db, payload?: DistancePayload) =>
  enqueue(tx, {
    kind: IFTA_DISTANCE_JOB,
    // A recompute has its own key so the hourly run never swallows it.
    dedupeKey: payload
      ? `${IFTA_DISTANCE_JOB}:${payload.truckId ?? "all"}:${payload.from}:${payload.to}`
      : IFTA_DISTANCE_JOB,
    maxAttempts: 5,
    ...(payload ? { payload } : {}),
  });

// The hourly queueing, for the compliance scan: only a tenant that reports IFTA.
export async function queueIftaDistanceIfOn(db: Db) {
  const [on] = await db.select({ id: iftaProfile.id }).from(iftaProfile).limit(1);
  if (on) await queueIftaDistance(db);
}

async function rewrite(db: Db, zone: string, truckId: string, days: string[]) {
  let n = 0;
  for (let i = 0; i < days.length; i += CHUNK) {
    const part = days.slice(i, i + CHUNK);
    n += await db.transaction((tx) =>
      rewriteDays(tx, zone, truckId, part[0] as string, part.at(-1) as string),
    );
  }
  return n;
}

export async function runDistance(db: Db, payload: DistancePayload, now = new Date()): Promise<number> {
  const zone = await fleetZone(db);
  let written = 0;
  if (payload.from && payload.to) {
    const from = payload.from;
    const to = payload.to;
    const days = daysFrom(from, to);
    const trucks = payload.truckId
      ? [payload.truckId]
      : await trucksInRange(
          db,
          new Date(Date.parse(`${from}T00:00:00Z`) - 2 * DAY_MS),
          new Date(Date.parse(`${to}T00:00:00Z`) + 2 * DAY_MS),
          from,
          to,
        );
    for (const t of trucks) written += await rewrite(db, zone, t, days);
    return written;
  }
  const cursor = await getTenantSetting<string>(db, CURSOR_KEY);
  const since = cursor ? new Date(Date.parse(cursor) - MARGIN_MS) : null;
  for (const t of await touchedTrucks(db, since)) {
    if (!t.truckId) continue;
    const from = localDay(t.first, zone);
    const last = localDay(t.last, zone);
    const to = new Date(Date.parse(`${last}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
    written += await rewrite(db, zone, t.truckId, daysFrom(from, to));
  }
  await setTenantSetting(db, CURSOR_KEY, now.toISOString());
  return written;
}

export function iftaDistanceHandler(db: Db): JobHandler {
  return {
    kind: IFTA_DISTANCE_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    async run(payload) {
      await runDistance(db, payload as DistancePayload);
    },
  };
}
