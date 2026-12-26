import { and, count, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import {
  load,
  loadTracking,
  type TrackingUpdateType,
  trackingLink,
  type trackingUpdate,
  trackingWebhook,
  trackingWebhookDelivery,
} from "../db/schema/index.js";
import { type Brand, getBrand } from "../email/brand.js";
import { featureOn } from "../features/store.js";
import { countOf, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { enqueue } from "../jobs/queue.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { findLoad } from "../loads/store.js";
import { retryWait } from "../webhooks/deliver.js";
import { sendWebhook, type WebhookSender } from "../webhooks/send.js";
import { newSecret, signatureHeader } from "../webhooks/sign.js";
import { type Resolver, resolveTarget, WebhookTargetError } from "../webhooks/ssrf.js";
import { lifetime, linkState, loadFacts, newToken } from "./store.js";
import type { TickDeps } from "./updates.js";
import { positionFor, trackingView } from "./view.js";

// A customer's tracking webhooks (decision B15): every update to the
// customer's loads whose tracking is on, signed with Standard Webhooks like
// R25's, sent through the same SSRF guard and sender, retried as jobs, logged,
// and switched off after the same run of failures. No principal owns one: the
// office manages them on the customer (customers:write).

export type TrackingWebhookRow = typeof trackingWebhook.$inferSelect;
export type TrackingDeliveryRow = typeof trackingWebhookDelivery.$inferSelect;

export const TRACKING_WEBHOOK_JOB = "tracking.webhook";
export const TRACKING_WEBHOOK_MAX_ATTEMPTS = 8;
export const MAX_TRACKING_WEBHOOKS = 5;
// The same schedule and switch-off rule as R25's webhooks (N10).
export const RETRY_SCHEDULE_MS = [5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 36_000_000];
export const AUTO_DISABLE_FAILURES = 10;
export const AUTO_DISABLE_MS = 3 * 86_400_000;
const PREVIOUS_SECRET_MS = 86_400_000;

// ---- the office's writes ----

export type WebhookInput = {
  url: string;
  description: string | null;
  types: TrackingUpdateType[] | null;
  positionMinutes: number | null;
};

const tooMany = () =>
  new Problem(
    409,
    "too-many-webhooks",
    "Too Many Webhooks",
    `at most ${MAX_TRACKING_WEBHOOKS} tracking webhooks per customer`,
  );

export async function createTrackingWebhook(
  tx: Tx,
  actor: SignedIn,
  customerId: string,
  input: WebhookInput,
): Promise<TrackingWebhookRow> {
  await tx.execute(sql`select pg_advisory_xact_lock(${tenantLockPart(`tracking.webhook:${customerId}`)})`);
  const [n] = await tx
    .select({ n: count() })
    .from(trackingWebhook)
    .where(and(eq(trackingWebhook.customerId, customerId), isNull(trackingWebhook.deletedAt)));
  if ((n?.n ?? 0) >= MAX_TRACKING_WEBHOOKS) throw tooMany();
  const [row] = await tx
    .insert(trackingWebhook)
    .values({ customerId, ...input, secret: newSecret(), createdBy: actor.principalId })
    .returning();
  if (!row) throw new Error("createTrackingWebhook: insert returned no row");
  return row;
}

// A webhook signed up on a link's page, for that link's load (src/tracking/signup.ts),
// pending until its receiver passes the check.
export const MAX_SIGNUP_WEBHOOKS = 2;
export async function createSignupWebhook(
  tx: Tx,
  source: { id: string; loadId: string },
  input: Omit<WebhookInput, "description">,
  secret: string,
): Promise<TrackingWebhookRow> {
  await tx.execute(sql`select pg_advisory_xact_lock(${tenantLockPart(`tracking.signup:${source.id}`)})`);
  const [n] = await tx
    .select({ n: count() })
    .from(trackingWebhook)
    .where(and(eq(trackingWebhook.sourceLinkId, source.id), isNull(trackingWebhook.deletedAt)));
  if ((n?.n ?? 0) >= MAX_SIGNUP_WEBHOOKS)
    throw new Problem(
      409,
      "too-many-webhooks",
      "Too Many Webhooks",
      `at most ${MAX_SIGNUP_WEBHOOKS} webhooks may be signed up from one tracking link`,
    );
  const [row] = await tx
    .insert(trackingWebhook)
    .values({
      loadId: source.loadId,
      sourceLinkId: source.id,
      ...input,
      description: "Signed up on the tracking page",
      secret,
      status: "pending",
    })
    .returning();
  if (!row) throw new Error("createSignupWebhook: insert returned no row");
  return row;
}

// A load's own webhooks, signed up on its links' pages.
export const listLoadWebhooks = (db: Pick<Db, "select">, loadId: string) =>
  db
    .select()
    .from(trackingWebhook)
    .where(and(eq(trackingWebhook.loadId, loadId), isNull(trackingWebhook.deletedAt)))
    .orderBy(trackingWebhook.createdAt);

export const listTrackingWebhooks = (db: Pick<Db, "select">, customerId: string) =>
  db
    .select()
    .from(trackingWebhook)
    .where(and(eq(trackingWebhook.customerId, customerId), isNull(trackingWebhook.deletedAt)))
    .orderBy(trackingWebhook.createdAt);

export async function findTrackingWebhook(db: Pick<Db, "select">, customerId: string, id: string) {
  const [row] = await db
    .select()
    .from(trackingWebhook)
    .where(
      and(
        eq(trackingWebhook.id, id),
        eq(trackingWebhook.customerId, customerId),
        isNull(trackingWebhook.deletedAt),
      ),
    );
  return row;
}

export async function updateTrackingWebhook(
  tx: Tx,
  row: TrackingWebhookRow,
  patch: { [K in keyof WebhookInput]?: WebhookInput[K] | undefined } & { enabled?: boolean | undefined },
): Promise<TrackingWebhookRow> {
  const { enabled, ...rest } = patch;
  const set: Partial<TrackingWebhookRow> = {};
  for (const [k, v] of Object.entries(rest)) if (v !== undefined) (set as Record<string, unknown>)[k] = v;
  if (enabled === true && row.status === "disabled")
    Object.assign(set, { status: "active", disabledAt: null, disabledReason: null, failedInRow: 0 });
  if (enabled === false && row.status === "active")
    Object.assign(set, {
      status: "disabled",
      disabledAt: new Date(),
      disabledReason: "turned off by the office",
    });
  if (!Object.keys(set).length) return row;
  const [out] = await tx.update(trackingWebhook).set(set).where(eq(trackingWebhook.id, row.id)).returning();
  return out ?? row;
}

export async function deleteTrackingWebhook(tx: Tx, row: TrackingWebhookRow): Promise<void> {
  await tx.update(trackingWebhook).set({ deletedAt: new Date() }).where(eq(trackingWebhook.id, row.id));
}

// A new secret; the old one still signs for a day, so the receiver can switch.
export async function rotateTrackingSecret(tx: Tx, row: TrackingWebhookRow): Promise<TrackingWebhookRow> {
  const [out] = await tx
    .update(trackingWebhook)
    .set({
      secret: newSecret(),
      previousSecret: row.secret,
      previousExpiresAt: new Date(Date.now() + PREVIOUS_SECRET_MS),
    })
    .where(eq(trackingWebhook.id, row.id))
    .returning();
  if (!out) throw new Error("rotateTrackingSecret: the webhook is gone");
  return out;
}

export async function listTrackingDeliveries(
  db: Pick<Db, "select">,
  webhookId: string,
  q: Paging & { before?: string | undefined },
) {
  const filters = eq(trackingWebhookDelivery.webhookId, webhookId);
  const rows = await db
    .select()
    .from(trackingWebhookDelivery)
    .where(and(filters, q.before ? lt(trackingWebhookDelivery.id, q.before) : undefined))
    .orderBy(desc(trackingWebhookDelivery.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, trackingWebhookDelivery, filters) };
}

// ---- queued by the tick ----

const host = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "webhook";
  }
};

// The link a webhook's payloads carry for a load: one of its own, made the
// first time, so the office can revoke it alone.
async function linkFor(tx: Tx, loadId: string, hook: TrackingWebhookRow): Promise<string> {
  const [had] = await tx
    .select({ token: trackingLink.token })
    .from(trackingLink)
    .where(
      and(
        eq(trackingLink.loadId, loadId),
        eq(trackingLink.webhookId, hook.id),
        isNull(trackingLink.revokedAt),
      ),
    )
    .limit(1);
  if (had) return had.token;
  const token = newToken();
  await tx.insert(trackingLink).values({
    loadId,
    kind: "link",
    label: `Webhook ${host(hook.url)}`,
    token,
    webhookId: hook.id,
    // A page sign-up's link goes when the link it was signed up from does.
    sourceLinkId: hook.sourceLinkId,
  });
  return token;
}

const carries = (hook: TrackingWebhookRow, type: TrackingUpdateType) =>
  type === "position" ? hook.positionMinutes !== null : !hook.types || hook.types.includes(type);

async function hooksOfLoad(db: Pick<Db, "select">, loadId: string) {
  const [row] = await db.select({ customerId: load.customerId }).from(load).where(eq(load.id, loadId));
  if (!row) return [];
  return db
    .select()
    .from(trackingWebhook)
    .where(
      and(
        or(eq(trackingWebhook.customerId, row.customerId), eq(trackingWebhook.loadId, loadId)),
        eq(trackingWebhook.status, "active"),
        isNull(trackingWebhook.deletedAt),
      ),
    );
}

// A customer's webhooks share their places in the delivery lane, and so do all
// that strangers signed up on tracking pages. Those of one load's pages count
// as one webhook, so whoever holds one link can't take every sign-up's place.
export const trackingPlaces = (hook: Pick<TrackingWebhookRow, "id" | "customerId" | "loadId">) =>
  hook.customerId
    ? { group: `tracking:${hook.customerId}`, key: hook.id }
    : { group: "tracking:sign-up", key: hook.loadId ?? hook.id };

async function queueDelivery(
  tx: Tx,
  hook: TrackingWebhookRow,
  loadId: string,
  type: TrackingUpdateType,
  key: string,
  body: Record<string, unknown>,
  now: Date,
) {
  const [d] = await tx
    .insert(trackingWebhookDelivery)
    // Queued at the tick's time: the position interval counts from it.
    .values({ webhookId: hook.id, loadId, type, key, body, createdAt: now })
    .onConflictDoNothing({
      target: [
        trackingWebhookDelivery.tenantId,
        trackingWebhookDelivery.webhookId,
        trackingWebhookDelivery.key,
      ],
    })
    .returning({ id: trackingWebhookDelivery.id });
  if (!d) return;
  await enqueue(tx, {
    kind: TRACKING_WEBHOOK_JOB,
    payload: { deliveryId: d.id },
    dedupeKey: `${TRACKING_WEBHOOK_JOB}:${d.id}`,
    concurrency: trackingPlaces(hook),
    maxAttempts: TRACKING_WEBHOOK_MAX_ATTEMPTS,
  });
}

type UpdateRow = typeof trackingUpdate.$inferSelect;

export async function queueWebhookUpdates(
  tx: Tx,
  deps: TickDeps,
  updates: UpdateRow[],
  brand: Brand,
  now: Date,
): Promise<void> {
  if (!deps.config.notifications.webhooks || !updates.length) return;
  const byLoad = new Map<string, UpdateRow[]>();
  for (const u of updates) byLoad.set(u.loadId, [...(byLoad.get(u.loadId) ?? []), u]);
  for (const [loadId, list] of byLoad) {
    const hooks = await hooksOfLoad(tx, loadId);
    if (!hooks.length) continue;
    const [sw] = await tx.select().from(loadTracking).where(eq(loadTracking.loadId, loadId));
    const view = await trackingView(tx, loadId, brand, sw?.precise ?? false, now);
    if (!view) continue;
    for (const hook of hooks) {
      for (const u of list) {
        if (!carries(hook, u.type)) continue;
        const token = await linkFor(tx, loadId, hook);
        await queueDelivery(
          tx,
          hook,
          loadId,
          u.type,
          `update:${u.id}`,
          {
            id: `trk_${u.id}`,
            type: `tracking.${u.type}`,
            version: 1,
            occurredAt: u.occurredAt.toISOString(),
            update: u.detail,
            load: view,
            link: `${deps.config.publicBaseUrl}/track/${token}`,
          },
          now,
        );
      }
    }
  }
}

// Each webhook with a position interval: a position for each of its
// customer's loads under way whose last one is due and that has a newer point
// (B14).
export async function queueWebhookPositions(db: Db, deps: TickDeps, now: Date): Promise<void> {
  if (!deps.config.notifications.webhooks) return;
  const hooks = await db
    .select()
    .from(trackingWebhook)
    .where(
      and(
        eq(trackingWebhook.status, "active"),
        isNull(trackingWebhook.deletedAt),
        sql`${trackingWebhook.positionMinutes} is not null`,
      ),
    );
  if (!hooks.length) return;
  const brand = await getBrand(db);
  const life = await lifetime(db);
  for (const hook of hooks) {
    const loads = await db
      .select({ id: load.id, precise: loadTracking.precise })
      .from(load)
      .innerJoin(loadTracking, eq(loadTracking.loadId, load.id))
      .where(
        and(
          hook.customerId ? eq(load.customerId, hook.customerId) : eq(load.id, hook.loadId as string),
          eq(loadTracking.enabled, true),
          isNull(load.cancelledAt),
        ),
      );
    for (const l of loads) {
      const [last] = await db
        .select({ at: trackingWebhookDelivery.createdAt, body: trackingWebhookDelivery.body })
        .from(trackingWebhookDelivery)
        .where(
          and(
            eq(trackingWebhookDelivery.webhookId, hook.id),
            eq(trackingWebhookDelivery.loadId, l.id),
            eq(trackingWebhookDelivery.type, "position"),
          ),
        )
        .orderBy(desc(trackingWebhookDelivery.createdAt))
        .limit(1);
      const every = (hook.positionMinutes as number) * 60_000;
      if (last && now.getTime() - last.at.getTime() < every - 30_000) continue;
      const record = await findLoad(db, l.id);
      if (!record) continue;
      const pos = await positionFor(db, record, l.precise, now);
      if (!pos) continue;
      const lastAt = (last?.body as { position?: { recordedAt?: string } } | undefined)?.position?.recordedAt;
      if (lastAt && Date.parse(lastAt) >= Date.parse(pos.recordedAt)) continue;
      const facts = await loadFacts(db, l.id);
      if (!facts) continue;
      await db.transaction(async (tx) => {
        const token = await linkFor(tx, l.id, hook);
        const [link] = await tx.select().from(trackingLink).where(eq(trackingLink.token, token));
        if (!link || linkState(link, facts, life, now) !== "active") return;
        const view = await trackingView(tx, l.id, brand, l.precise, now);
        if (!view) return;
        const minute = Math.floor(now.getTime() / 60_000);
        await queueDelivery(
          tx,
          hook,
          l.id,
          "position",
          `position:${l.id}:${minute}`,
          {
            id: `trkpos_${hook.id.slice(-12)}_${l.id.slice(-12)}_${minute}`,
            type: "tracking.position",
            version: 1,
            occurredAt: pos.recordedAt,
            update: {},
            position: pos,
            load: view,
            link: `${deps.config.publicBaseUrl}/track/${token}`,
          },
          now,
        );
      });
    }
  }
}

// ---- the delivery job ----

export type DeliverDeps = {
  config: TickDeps["config"];
  send?: WebhookSender;
  resolve?: Resolver;
  now?: () => Date;
};

async function finish(db: Db, id: string, set: Partial<TrackingDeliveryRow>) {
  await db.update(trackingWebhookDelivery).set(set).where(eq(trackingWebhookDelivery.id, id));
}

async function disable(db: Db, hookId: string, reason: string, now: Date) {
  await db
    .update(trackingWebhook)
    .set({ status: "disabled", disabledAt: now, disabledReason: reason })
    .where(and(eq(trackingWebhook.id, hookId), eq(trackingWebhook.status, "active")));
}

export async function deliverTrackingWebhook(db: Db, deps: DeliverDeps, deliveryId: string, attempt: number) {
  const now = deps.now?.() ?? new Date();
  const [found] = await db
    .select({ d: trackingWebhookDelivery, hook: trackingWebhook })
    .from(trackingWebhookDelivery)
    .innerJoin(trackingWebhook, eq(trackingWebhook.id, trackingWebhookDelivery.webhookId))
    .where(eq(trackingWebhookDelivery.id, deliveryId));
  if (found?.d.status !== "pending") return "done";
  const { d, hook } = found;
  const skip = async (why: string) => {
    await finish(db, d.id, { status: "skipped", lastError: why, finishedAt: now });
    return "skipped";
  };
  if (hook.deletedAt) return skip("the webhook was deleted");
  if (!deps.config.notifications.webhooks) return skip("webhooks are turned off on this server");
  if (hook.status !== "active") return skip("the webhook is turned off");
  // Still shared: the load's tracking on now.
  const [sw] = await db.select().from(loadTracking).where(eq(loadTracking.loadId, d.loadId));
  if (!sw?.enabled) return skip("the load's tracking was turned off");
  if (!(await featureOn(db, "tracking"))) return skip("the company has tracking switched off");
  const body = JSON.stringify(d.body);
  const messageId = String((d.body as { id?: string }).id ?? d.id);
  const timestamp = Math.floor(now.getTime() / 1000);
  const secrets = [hook.secret];
  if (hook.previousSecret && hook.previousExpiresAt && hook.previousExpiresAt > now)
    secrets.push(hook.previousSecret);
  const headers = {
    "user-agent": "olliefms-webhooks/1",
    "content-type": "application/json",
    "webhook-id": messageId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signatureHeader(secrets, messageId, timestamp, body),
  };
  await db
    .update(trackingWebhookDelivery)
    .set({ attempts: sql`${trackingWebhookDelivery.attempts} + 1` })
    .where(eq(trackingWebhookDelivery.id, d.id));
  let outcome: { status: number; snippet: string; latencyMs: number; retryAfterMs?: number } | null = null;
  let error: string | null = null;
  try {
    const cfg = deps.config.notifications;
    const target = await resolveTarget(
      hook.url,
      { allowHttp: cfg.webhookAllowHttp, allowedCidrs: cfg.webhookAllowedCidrs },
      deps.resolve,
    );
    outcome = await (deps.send ?? sendWebhook)(target, headers, body);
  } catch (err) {
    error = err instanceof WebhookTargetError ? `refused target: ${err.message}` : (err as Error).message;
  }
  const record = {
    lastStatusCode: outcome?.status ?? null,
    lastLatencyMs: outcome?.latencyMs ?? null,
    lastError: error,
    responseSnippet: outcome?.snippet ?? null,
  };
  if (outcome && outcome.status >= 200 && outcome.status < 300) {
    await finish(db, d.id, { ...record, status: "succeeded", finishedAt: now });
    await db
      .update(trackingWebhook)
      .set({ lastSuccessAt: now, failedInRow: 0 })
      .where(eq(trackingWebhook.id, hook.id));
    return "succeeded";
  }
  await finish(db, d.id, { ...record, lastError: error ?? `answered ${outcome?.status}` });
  if (outcome?.status === 410) {
    await finish(db, d.id, { status: "failed", finishedAt: now });
    await disable(db, hook.id, "the receiver answered 410 Gone", now);
    return "gone";
  }
  const wait = RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1] ?? 0;
  throw new RetryableJobError(
    error ?? `the receiver answered ${outcome?.status}`,
    retryWait(wait, outcome?.retryAfterMs),
  );
}

export async function giveUpTrackingDelivery(db: Db, deliveryId: string, error: string, now: Date) {
  const [d] = await db
    .update(trackingWebhookDelivery)
    .set({ status: "failed", lastError: error, finishedAt: now })
    .where(eq(trackingWebhookDelivery.id, deliveryId))
    .returning();
  if (!d) return;
  const [hook] = await db
    .update(trackingWebhook)
    .set({ failedInRow: sql`${trackingWebhook.failedInRow} + 1` })
    .where(eq(trackingWebhook.id, d.webhookId))
    .returning();
  if (hook?.status !== "active" || hook.failedInRow < AUTO_DISABLE_FAILURES) return;
  const since = hook.lastSuccessAt ?? hook.createdAt;
  if (now.getTime() - since.getTime() < AUTO_DISABLE_MS) return;
  await disable(
    db,
    hook.id,
    `${hook.failedInRow} deliveries in a row failed and none succeeded for 3 days`,
    now,
  );
}

export function trackingWebhookHandler(db: Db, deps: DeliverDeps): JobHandler {
  return {
    kind: TRACKING_WEBHOOK_JOB,
    outside: { inDemo: "skip" },
    lane: "delivery",
    maxAttempts: TRACKING_WEBHOOK_MAX_ATTEMPTS,
    backoff: { baseMs: 1_000, capMs: 1_000 },
    async run(payload, job) {
      await deliverTrackingWebhook(db, deps, String(payload.deliveryId), job.attempts);
    },
    async giveUp(payload, error) {
      await giveUpTrackingDelivery(db, String(payload.deliveryId), error, deps.now?.() ?? new Date());
    },
  };
}

// Old delivery log rows, with the webhook delivery log's retention.
export async function pruneTrackingDeliveries(db: Pick<Db, "delete">, olderThan: Date) {
  await db.delete(trackingWebhookDelivery).where(lt(trackingWebhookDelivery.createdAt, olderThan));
}
