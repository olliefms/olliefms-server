import { and, asc, eq, gt, inArray, lte, sql } from "drizzle-orm";
import { pruneLinks } from "../agentLinks/store.js";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import {
  events,
  getTenantSetting,
  loadStop,
  loadTracking,
  setTenantSetting,
  type TrackingUpdateType,
  trackingLink,
  trackingSnapshot,
  trackingUpdate,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { getBrand } from "../email/brand.js";
import { featureOn } from "../features/store.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { forEachTenant } from "../tenancy/store.js";
import { sendEmailUpdates } from "./emailUpdates.js";
import { pruneUnconfirmed } from "./store.js";
import { type TrackingView, trackingView } from "./view.js";
import { pruneTrackingDeliveries, queueWebhookPositions, queueWebhookUpdates } from "./webhooks.js";

// Pushed tracking updates (decisions B12 to B16; docs/STATE_MACHINES.md
// section 37). Once a minute, per tenant, the tracking.tick job follows the
// event journal from its cursor (a tenant setting), works out what changed on
// each load with tracking on by comparing the load's view with its last
// snapshot, writes one tracking_update per change, and queues a webhook
// delivery per customer webhook. Email updates and position intervals are
// sent from the same tick. Writers change nothing for any of it.

export const TRACKING_TICK_JOB = "tracking.tick";
export const CURSOR_KEY = "tracking.events_cursor";
const TICK_MS = 60_000;
const BATCH = 500;
// An ETA is news when it moves this far, and at most this often per stop (B13).
export const ETA_MOVE_MS = 30 * 60_000;
export const ETA_EVERY_MS = 30 * 60_000;
// Updates are kept this long for email batching and the log.
const UPDATE_RETENTION_MS = 30 * 86_400_000;

type StopSnap = {
  arrivedAt: string | null;
  departedAt: string | null;
  eta: string | null;
  etaSentAt: string | null;
};
export type Snapshot = { status: TrackingView["status"]; stops: Record<string, StopSnap> };

export type UpdateDetail = {
  status?: TrackingView["status"];
  stop?: { position: number; type: string; name: string; city: string; state: string; timezone: string };
  at?: string | null;
  eta?: string | null;
  checkCall?: { status: string; delayReason: string | null };
};
export type NewUpdate = { type: TrackingUpdateType; occurredAt: Date; detail: UpdateDetail };

const stopOf = (s: TrackingView["stops"][number]) => ({
  position: s.position,
  type: s.type,
  name: s.name,
  city: s.city,
  state: s.state,
  timezone: s.timezone,
});

function snapshotOf(v: TrackingView, prior: Snapshot | null): Snapshot {
  return {
    status: v.status,
    stops: Object.fromEntries(
      v.stops.map((s) => {
        const was = prior?.stops[String(s.position)];
        return [
          String(s.position),
          {
            arrivedAt: s.arrivedAt,
            departedAt: s.departedAt,
            eta: was?.eta ?? null,
            etaSentAt: was?.etaSentAt ?? null,
          },
        ];
      }),
    ),
  };
}

const ORDER: TrackingView["status"][] = ["booked", "dispatched", "in_transit", "delivered"];

// What changed between the last snapshot and the view now, and the new
// snapshot. Pure: src/tracking/updates.ts writes both.
export function changesBetween(
  prior: Snapshot | null,
  v: TrackingView,
  now: Date,
): { updates: NewUpdate[]; next: Snapshot } {
  const next = snapshotOf(v, prior);
  const was: Snapshot = prior ?? { status: "booked", stops: {} };
  const updates: NewUpdate[] = [];
  const reached = (s: TrackingView["status"]) =>
    ORDER.indexOf(v.status) >= ORDER.indexOf(s) && ORDER.indexOf(was.status) < ORDER.indexOf(s);
  if (v.status === "cancelled" && was.status !== "cancelled")
    updates.push({ type: "cancelled", occurredAt: now, detail: { status: "cancelled" } });
  if (v.status !== "cancelled" && reached("dispatched"))
    updates.push({ type: "dispatched", occurredAt: now, detail: { status: v.status } });
  for (const s of v.stops) {
    const before = was.stops[String(s.position)];
    const snap = next.stops[String(s.position)] as StopSnap;
    if (s.arrivedAt && !before?.arrivedAt)
      updates.push({
        type: "arrived",
        occurredAt: new Date(s.arrivedAt),
        detail: { stop: stopOf(s), at: s.arrivedAt },
      });
    if (s.departedAt && !before?.departedAt)
      updates.push({
        type: "departed",
        occurredAt: new Date(s.departedAt),
        detail: { stop: stopOf(s), at: s.departedAt },
      });
    if (s.eta && !s.arrivedAt) {
      const sent = snap.eta ? Date.parse(snap.eta) : null;
      const moved = sent === null || Math.abs(Date.parse(s.eta) - sent) >= ETA_MOVE_MS;
      const due = !snap.etaSentAt || now.getTime() - Date.parse(snap.etaSentAt) >= ETA_EVERY_MS;
      if (moved && due) {
        updates.push({ type: "eta_changed", occurredAt: now, detail: { stop: stopOf(s), eta: s.eta } });
        snap.eta = s.eta;
        snap.etaSentAt = now.toISOString();
      }
    }
  }
  if (v.status === "delivered" && was.status !== "delivered")
    updates.push({ type: "delivered", occurredAt: now, detail: { status: "delivered" } });
  return { updates, next };
}

async function priorSnapshot(db: Pick<Db, "select">, loadId: string): Promise<Snapshot | null> {
  const [row] = await db.select().from(trackingSnapshot).where(eq(trackingSnapshot.loadId, loadId));
  return (row?.snapshot as Snapshot | undefined) ?? null;
}

async function saveSnapshot(tx: Tx, loadId: string, snap: Snapshot) {
  await tx
    .insert(trackingSnapshot)
    .values({ loadId, snapshot: snap })
    .onConflictDoUpdate({ target: trackingSnapshot.loadId, set: { snapshot: snap, updatedAt: new Date() } });
}

// The load as it is now, as the baseline: called when its tracking is turned
// on, so only what happens after is pushed.
export async function takeSnapshot(tx: Tx, loadId: string, now = new Date()): Promise<void> {
  const v = await trackingView(
    tx,
    loadId,
    { name: "", replyTo: null, mainColor: null, menuColor: null, logo: null },
    false,
    now,
  );
  if (!v) return;
  const prior = await priorSnapshot(tx, loadId);
  const snap = snapshotOf(v, prior);
  // ETAs already known are the baseline too.
  for (const s of v.stops) {
    const st = snap.stops[String(s.position)];
    if (st && s.eta && !st.eta) {
      st.eta = s.eta;
      st.etaSentAt = now.toISOString();
    }
  }
  await saveSnapshot(tx, loadId, snap);
}

async function writeUpdates(tx: Tx, loadId: string, list: NewUpdate[]) {
  if (!list.length) return [];
  return tx
    .insert(trackingUpdate)
    .values(list.map((u) => ({ loadId, type: u.type, occurredAt: u.occurredAt, detail: u.detail })))
    .returning();
}

const enabled = async (db: Pick<Db, "select">, loadIds: string[]) => {
  if (!loadIds.length) return [];
  const rows = await db
    .select({ loadId: loadTracking.loadId })
    .from(loadTracking)
    .where(and(inArray(loadTracking.loadId, loadIds), eq(loadTracking.enabled, true)));
  return rows.map((r) => r.loadId);
};

const loadsOnTrip = async (db: Pick<Db, "selectDistinct">, tripId: string) =>
  (
    await db
      .selectDistinct({ loadId: loadStop.loadId })
      .from(tripStop)
      .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
      .innerJoin(trip, eq(trip.id, tripStop.tripId))
      .where(eq(tripStop.tripId, tripId))
  ).map((r) => r.loadId);

const FOLLOWED = ["trip.updated", "check_call.created", "load.updated"];

// One pass over the journal past the cursor, in one transaction with the
// cursor's move, so a pass that fails is done again whole. Returns whether
// there may be more.
// While the company has tracking off it only keeps up: what happens meanwhile
// is told to nobody, then or once it is on again.
export async function followJournal(
  db: Db,
  deps: TickDeps,
  now = new Date(),
  telling = true,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    // One follower per tenant at a time, on any instance.
    const [got] = (
      await tx.execute<{ ok: boolean }>(
        sql`select pg_try_advisory_xact_lock(${tenantLockPart("tracking.follow")}) as ok`,
      )
    ).rows;
    if (!got?.ok) return false;
    const [head] = await tx.select({ id: sql<string>`coalesce(max(${events.id}), 0)` }).from(events);
    const upTo = Number(head?.id ?? 0);
    const cursor = await getTenantSetting<number>(tx, CURSOR_KEY);
    if (cursor === null) {
      // First run: from now on, never the history.
      await setTenantSetting(tx, CURSOR_KEY, upTo);
      return false;
    }
    const batch = await tx
      .select()
      .from(events)
      .where(and(gt(events.id, Number(cursor)), lte(events.id, upTo), inArray(events.type, FOLLOWED)))
      .orderBy(asc(events.id))
      .limit(BATCH);
    const touched = new Set<string>();
    const calls: Array<{ loadIds: string[]; at: Date; status: string; delayReason: string | null }> = [];
    for (const e of batch) {
      const payload = e.payload as Record<string, unknown>;
      if (e.type === "load.updated") touched.add(e.entityId);
      else if (e.type === "trip.updated") for (const id of await loadsOnTrip(tx, e.entityId)) touched.add(id);
      else if (e.type === "check_call.created" && typeof payload.tripId === "string") {
        const ids = await loadsOnTrip(tx, payload.tripId);
        for (const id of ids) touched.add(id);
        calls.push({
          loadIds: ids,
          at: e.occurredAt,
          status: String(payload.status),
          delayReason: typeof payload.delayReason === "string" ? payload.delayReason : null,
        });
      }
    }
    const on = new Set(await enabled(tx, [...touched]));
    const brand = await getBrand(tx);
    const written = [];
    for (const loadId of on) {
      const v = await trackingView(tx, loadId, brand, false, now);
      if (!v) continue;
      const { updates, next } = changesBetween(await priorSnapshot(tx, loadId), v, now);
      if (!telling) {
        await saveSnapshot(tx, loadId, next);
        continue;
      }
      for (const c of calls)
        if (c.loadIds.includes(loadId))
          updates.push({
            type: "check_call",
            occurredAt: c.at,
            detail: { checkCall: { status: c.status, delayReason: c.delayReason } },
          });
      await saveSnapshot(tx, loadId, next);
      written.push(...(await writeUpdates(tx, loadId, updates)));
    }
    await queueWebhookUpdates(tx, deps, written, brand, now);
    const full = batch.length === BATCH;
    const last = batch.at(-1);
    await setTenantSetting(tx, CURSOR_KEY, full && last ? last.id : upTo);
    return full;
  });
}

export type TickDeps = {
  config: Pick<Config, "email" | "publicBaseUrl" | "notifications" | "modules">;
  wake?: () => void;
};

// One tenant's minute: the journal, webhook positions, email.
export async function tickTenant(db: Db, deps: TickDeps, now = new Date()): Promise<void> {
  const telling = await featureOn(db, "tracking");
  for (let i = 0; i < 20 && (await followJournal(db, deps, now, telling)); i++) {}
  if (telling) {
    await queueWebhookPositions(db, deps, now);
    await sendEmailUpdates(db, deps, now);
  } else {
    // What was written before the switch and not yet emailed is old news by the
    // time tracking is on again.
    await db.execute(sql`update ${trackingLink} l set updates_through = u.newest
      from (select load_id, max(id) as newest from ${trackingUpdate} group by load_id) u
      where u.load_id = l.load_id and coalesce(l.updates_through, 0) < u.newest`);
  }
  await db
    .delete(trackingUpdate)
    .where(lte(trackingUpdate.createdAt, new Date(now.getTime() - UPDATE_RETENTION_MS)));
  // The delivery log keeps the R25 webhook log's retention.
  const days = deps.config.notifications.webhookLogRetentionDays;
  await pruneUnconfirmed(db, now);
  await pruneTrackingDeliveries(db, new Date(now.getTime() - days * 86_400_000));
}

export const queueTrackingTick = (db: Db, runAfter = new Date()) =>
  // Instance-level: the job runs each tenant in turn.
  asSystem(() =>
    enqueue(db, { kind: TRACKING_TICK_JOB, dedupeKey: TRACKING_TICK_JOB, maxAttempts: 5, runAfter }),
  );

export function trackingTickHandler(db: Db, deps: TickDeps): JobHandler {
  return {
    kind: TRACKING_TICK_JOB,
    lane: "default",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 10_000, capMs: 300_000 },
    async run() {
      const started = Date.now();
      try {
        // Nothing of tracking's: this is what runs every minute. All companies'
        // at once, the closed ones' too, which are not visited below.
        await asSystem(() => pruneLinks(db, new Date())).catch((err: Error) =>
          console.warn("tracking.tick: ended agent links were not deleted", err.message),
        );
        await forEachTenant(db, async () => {
          try {
            await tickTenant(db, deps);
          } catch (err) {
            // One tenant's failure never holds back the others; its cursor
            // stays, so the next minute does the work again.
            console.warn("tracking.tick: a tenant's pass failed", err instanceof Error ? err.message : err);
          }
        });
      } finally {
        await queueTrackingTick(db, new Date(Math.max(Date.now(), started + TICK_MS)));
      }
      deps.wake?.();
    },
  };
}
