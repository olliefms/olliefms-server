import { and, eq, isNull, sql } from "drizzle-orm";
import type { NotificationsConfig } from "../config.js";
import { BUILTIN_ISSUER } from "../core/auth/directory.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { Db, Tx } from "../db/client.js";
import {
  driver,
  notification,
  notificationAudience,
  principal,
  webhook,
  webhookDelivery,
} from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import {
  type Candidate,
  isNotificationType,
  NOTIFICATION_TYPES,
  type NotificationType,
  reaches,
} from "../notifications/catalog.js";
import { WEBHOOK_JOB, WEBHOOK_MAX_ATTEMPTS, webhookCarries } from "../notifications/fanout.js";
import { raiseNotification } from "../notifications/raise.js";
import { presentNotification } from "../policy/notifications.js";
import { sendWebhook, type WebhookSender } from "./send.js";
import { signatureHeader } from "./sign.js";
import { type Resolver, resolveTarget, WebhookTargetError } from "./ssrf.js";
import type { DeliveryRow, WebhookRow } from "./store.js";

// The webhook.deliver job: one notification (or a ping) to one webhook.

// The wait after each failed try (decision N10's schedule): about 5 s, 5 min,
// 30 min, 2 h, 5 h, 10 h and 10 h, eight tries over a little more than a day.
export const RETRY_SCHEDULE_MS = [5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000, 36_000_000];
// Switched off after this many deliveries given up on in a row, with no
// success for AUTO_DISABLE_MS.
export const AUTO_DISABLE_FAILURES = 10;
export const AUTO_DISABLE_MS = 3 * 86_400_000;

export type DeliverDeps = {
  config: NotificationsConfig;
  send?: WebhookSender;
  resolve?: Resolver;
  now?: () => Date;
  // What a built-in account is entitled to now (BuiltinAccounts.entitlement),
  // in built-in mode: null when the account is not active or not built in.
  entitlement?: (tx: Tx, principalId: string) => Promise<readonly string[] | null>;
};

type Loaded = { d: DeliveryRow; hook: WebhookRow };

// The body a receiver gets: the delivery id, the type and the notification as
// the owner's own list shows it (N11).
export function webhookBody(deliveryId: string, n: typeof notification.$inferSelect | null, at: Date) {
  if (!n) return { id: deliveryId, type: "webhook.ping", timestamp: at.toISOString(), data: {} };
  return {
    id: deliveryId,
    type: n.type,
    timestamp: at.toISOString(),
    data: { ...presentNotification(n), causeEventId: n.causeEventId },
  };
}

async function finish(db: Db, id: string, set: Partial<DeliveryRow>) {
  await db.update(webhookDelivery).set(set).where(eq(webhookDelivery.id, id));
}

// Switches the webhook off and tells its owner, unless it is off already.
async function disable(db: Db, hookId: string, reason: string, now: Date) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .update(webhook)
      .set({ status: "disabled", disabledAt: now, disabledReason: reason })
      .where(and(eq(webhook.id, hookId), eq(webhook.status, "active")))
      .returning();
    if (!row) return;
    raiseNotification(tx, {
      type: "webhook.disabled",
      entity: { kind: "webhook", id: row.id },
      data: { url: row.url, reason },
      target: { kind: "principal", principalId: row.principalId },
      key: `webhook.disabled:${row.id}:${now.toISOString()}`,
    });
  });
}

// The webhook's owner as fan-out would see it now, or null when it is not
// active. The audience record is a copy of the owner's last token, so a
// built-in account's scopes are cut to its entitlement now, as fan-out cuts
// them; the webhook's own scopes are only a ceiling on what it subscribed to.
async function ownerNow(db: Db, deps: DeliverDeps, principalId: string): Promise<Candidate | null> {
  return db.transaction(async (tx) => {
    const entitled = deps.entitlement ? await deps.entitlement(tx, principalId) : null;
    const [owner] = await tx
      .select({
        scopes: notificationAudience.scopes,
        truckId: notificationAudience.truckId,
        issuer: principal.issuer,
        kind: principal.kind,
      })
      .from(principal)
      .innerJoin(notificationAudience, eq(notificationAudience.principalId, principal.id))
      .where(and(eq(principal.id, principalId), eq(principal.status, "active")));
    if (!owner) return null;
    if (owner.kind === "device")
      return owner.truckId
        ? { kind: "device", principalId, scopes: owner.scopes, truckId: owner.truckId }
        : null;
    let scopes: readonly string[] = owner.scopes;
    if (deps.entitlement) {
      if (entitled === null && owner.issuer === BUILTIN_ISSUER) return null;
      if (entitled !== null) scopes = owner.scopes.filter((s) => entitled.includes(s));
    }
    const [profile] = await tx
      .select({ id: driver.id })
      .from(driver)
      .where(and(eq(driver.principalId, principalId), isNull(driver.archivedAt)));
    return { kind: "token", principalId, scopes, ...(profile ? { driverProfileId: profile.id } : {}) };
  });
}

// Whether the owner still gets this notification. A compliance notice reaches a
// holder of compliance:read, or the driver it is about through me:read; its
// row names that driver as its entity.
function stillReaches(n: typeof notification.$inferSelect, def: NotificationType, owner: Candidate): boolean {
  if (!hasScope(owner.scopes, SCOPE.notificationsRead)) return false;
  if (n.type === "compliance.expiring")
    return reaches(
      n.type,
      { kind: "compliance", driverId: n.entityKind === DRIVER_KIND ? n.entityId : null },
      owner,
    );
  return def.scopes.some((s) => hasScope(owner.scopes, s));
}

export async function deliverWebhook(
  db: Db,
  deps: DeliverDeps,
  deliveryId: string,
  attempt: number,
): Promise<string> {
  const now = deps.now?.() ?? new Date();
  const [found] = (await db
    .select({ d: webhookDelivery, hook: webhook })
    .from(webhookDelivery)
    .innerJoin(webhook, eq(webhook.id, webhookDelivery.webhookId))
    .where(eq(webhookDelivery.id, deliveryId))) as Loaded[];
  if (!found || found.d.status === "succeeded") return "done";
  const { d, hook } = found;
  const skip = async (why: string) => {
    await finish(db, d.id, { status: "skipped", lastError: why, finishedAt: now });
    return "skipped";
  };
  if (hook.deletedAt) return skip("the webhook was deleted");
  if (!deps.config.webhooks) return skip("webhooks are turned off on this server");
  if (hook.status !== "active") {
    await finish(db, d.id, { status: "failed", lastError: "the webhook is turned off", finishedAt: now });
    return "disabled";
  }
  let n: typeof notification.$inferSelect | null = null;
  if (d.notificationId !== null) {
    const [row] = await db.select().from(notification).where(eq(notification.id, d.notificationId));
    if (!row || row.recipientPrincipalId !== hook.principalId) return skip("the notification is gone");
    n = row;
    // Never more than the owner gets now: the owner active, and the type's
    // scope still in both the owner's record and the webhook's grant.
    const def: NotificationType | null = isNotificationType(row.type) ? NOTIFICATION_TYPES[row.type] : null;
    const owner = def ? await ownerNow(db, deps, hook.principalId) : null;
    if (!def || !owner || !webhookCarries(def, hook.scopes) || !stillReaches(row, def, owner))
      return skip("the owner or the webhook no longer holds this notification's scope");
  }
  const messageId = n ? `ntf_${n.id}` : `ping_${d.id}`;
  const body = JSON.stringify(webhookBody(messageId, n, now));
  const timestamp = Math.floor(now.getTime() / 1000);
  const secrets = [hook.secret];
  if (hook.previousSecret && hook.previousExpiresAt && hook.previousExpiresAt > now)
    secrets.push(hook.previousSecret);
  const headers = {
    "user-agent": "olliefms-webhooks/1",
    "webhook-id": messageId,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": signatureHeader(secrets, messageId, timestamp, body),
  };
  await db
    .update(webhookDelivery)
    .set({ attempts: sql`${webhookDelivery.attempts} + 1` })
    .where(eq(webhookDelivery.id, d.id));
  let outcome: { status: number; snippet: string; latencyMs: number; retryAfterMs?: number } | null = null;
  let error: string | null = null;
  try {
    const target = await resolveTarget(
      hook.url,
      { allowHttp: deps.config.webhookAllowHttp, allowedCidrs: deps.config.webhookAllowedCidrs },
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
    await db.update(webhook).set({ lastSuccessAt: now, failedInRow: 0 }).where(eq(webhook.id, hook.id));
    return "succeeded";
  }
  await finish(db, d.id, { ...record, lastError: error ?? `answered ${outcome?.status}` });
  if (outcome?.status === 410) {
    // Gone: the receiver asked not to be sent anything more.
    await finish(db, d.id, { status: "failed", finishedAt: now });
    await disable(db, hook.id, "the receiver answered 410 Gone", now);
    return "gone";
  }
  const wait = RETRY_SCHEDULE_MS[Math.min(attempt, RETRY_SCHEDULE_MS.length) - 1] ?? 0;
  throw new RetryableJobError(
    error ?? `the receiver answered ${outcome?.status}`,
    Math.max(wait, outcome?.retryAfterMs ?? 0),
  );
}

// Given up on: logged as failed, and the webhook switched off once it has
// failed AUTO_DISABLE_FAILURES deliveries in a row with no success for three days.
export async function giveUpDelivery(db: Db, deliveryId: string, error: string, now: Date) {
  const [d] = await db
    .update(webhookDelivery)
    .set({ status: "failed", lastError: error, finishedAt: now })
    .where(eq(webhookDelivery.id, deliveryId))
    .returning();
  if (!d) return;
  const [hook] = await db
    .update(webhook)
    .set({ failedInRow: sql`${webhook.failedInRow} + 1` })
    .where(eq(webhook.id, d.webhookId))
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

export function webhookHandler(db: Db, deps: DeliverDeps): JobHandler {
  return {
    kind: WEBHOOK_JOB,
    lane: "delivery",
    maxAttempts: WEBHOOK_MAX_ATTEMPTS,
    // The schedule comes from each retry's Retry-After (RETRY_SCHEDULE_MS).
    backoff: { baseMs: 1_000, capMs: 1_000 },
    async run(payload, job) {
      await deliverWebhook(db, deps, String(payload.deliveryId), job.attempts);
    },
    async giveUp(payload, error) {
      await giveUpDelivery(db, String(payload.deliveryId), error, deps.now?.() ?? new Date());
    },
  };
}
