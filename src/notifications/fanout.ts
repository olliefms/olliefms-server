import { and, eq, inArray, isNull } from "drizzle-orm";
import type { NotificationsConfig } from "../config.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { Db, Tx } from "../db/client.js";
import {
  notification,
  notificationSetting,
  pushSubscription,
  webhook,
  webhookDelivery,
} from "../db/schema/index.js";
import { writeInIdOrder } from "../events/journal.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { candidates } from "./audience.js";
import {
  isNotificationType,
  NOTIFICATION_TYPES,
  type NotificationType,
  reaches,
  type Target,
} from "./catalog.js";
import { FANOUT_JOB, type Raised } from "./raise.js";

export const PUSH_JOB = "push.deliver";
export const WEBHOOK_JOB = "webhook.deliver";
export const PUSH_MAX_ATTEMPTS = 5;
export const WEBHOOK_MAX_ATTEMPTS = 8;
// Webhook calls one owner's receivers may hold open at once, across every
// instance, so a slow receiver never takes every delivery slot from everyone
// else's push and webhooks.
export const WEBHOOK_OWNER_CONCURRENCY = 2;
export const webhookConcurrencyKey = (ownerPrincipalId: string) => `webhook-owner:${ownerPrincipalId}`;

type Payload = Raised & { eventId: number | null };

export type FanoutDeps = {
  config: NotificationsConfig;
  // Built-in mode: what a person is entitled to now.
  entitlement?: (tx: Tx, principalId: string) => Promise<readonly string[] | null>;
  now?: () => Date;
  // Tells the runner that delivery jobs were queued.
  wake?: () => void;
};

// The webhook may carry this type: one of the type's scopes was granted to the
// token that registered it.
export const webhookCarries = (def: NotificationType, scopes: readonly string[]) =>
  def.scopes.some((s: Scope) => hasScope(scopes, s));

// Works out who gets a raised notification and inserts one row each, then
// queues its push messages and webhook deliveries. The rows go in at commit
// under the events lock like any notification, so their ids commit in order.
// Safe to repeat: a recipient who already has the notification (the same
// key) gets nothing more.
export async function fanout(db: Db, deps: FanoutDeps, n: Payload): Promise<number> {
  if (!isNotificationType(n.type)) throw new Error(`fanout: unknown notification type ${n.type}`);
  const def: NotificationType = NOTIFICATION_TYPES[n.type];
  const now = deps.now?.() ?? new Date();
  const cfg = deps.config;
  let inserted = 0;
  await db.transaction(async (tx) => {
    const target = n.target as Target;
    const found = await candidates(tx, {
      ttlDays: cfg.audienceTtlDays,
      now,
      ...(target.kind === "principal" ? { only: [target.principalId] } : {}),
      ...(deps.entitlement ? { entitlement: deps.entitlement } : {}),
    });
    // Only those who can read notifications: a truck device holds no
    // notifications:read, so a crew notification reaches its drivers only.
    const recipients = found
      .filter((c) => hasScope(c.scopes, SCOPE.notificationsRead) && reaches(n.type, target, c))
      .map((c) => c.principalId);
    if (!recipients.length) return;
    const settings = await tx
      .select()
      .from(notificationSetting)
      .where(and(eq(notificationSetting.type, n.type), inArray(notificationSetting.principalId, recipients)));
    const subs = cfg.vapidSubject
      ? await tx
          .select({ id: pushSubscription.id, principalId: pushSubscription.principalId })
          .from(pushSubscription)
          .where(inArray(pushSubscription.principalId, recipients))
      : [];
    const hooks =
      cfg.webhooks && def.webhook
        ? (
            await tx
              .select({
                id: webhook.id,
                principalId: webhook.principalId,
                types: webhook.types,
                scopes: webhook.scopes,
                status: webhook.status,
              })
              .from(webhook)
              .where(and(inArray(webhook.principalId, recipients), isNull(webhook.deletedAt)))
          ).filter((h) => (h.types === null || h.types.includes(n.type)) && webhookCarries(def, h.scopes))
        : [];
    writeInIdOrder(tx, async (t) => {
      for (const principalId of recipients) {
        const s = settings.find((x) => x.principalId === principalId);
        const wants = { inApp: s?.inApp ?? true, push: s?.push ?? true, webhook: s?.webhook ?? true };
        if (!wants.inApp && !wants.push && !wants.webhook) continue;
        const [row] = await t
          .insert(notification)
          .values({
            recipientPrincipalId: principalId,
            type: n.type,
            entityKind: n.entity.kind,
            entityId: n.entity.id,
            payload: n.data,
            causeEventId: n.eventId,
            dedupeKey: n.key,
            // In-app turned off: it arrives already read, for push and webhooks only.
            readAt: wants.inApp ? null : now,
          })
          .onConflictDoNothing({ target: [notification.recipientPrincipalId, notification.dedupeKey] })
          .returning({ id: notification.id });
        if (!row) continue;
        inserted++;
        if (wants.push) {
          for (const sub of subs.filter((x) => x.principalId === principalId)) {
            await enqueue(t, {
              kind: PUSH_JOB,
              payload: { notificationId: row.id, subscriptionId: sub.id },
              maxAttempts: PUSH_MAX_ATTEMPTS,
            });
          }
        }
        if (wants.webhook) {
          for (const h of hooks.filter((x) => x.principalId === principalId)) {
            // A webhook that is off logs what it missed, as failed and not
            // sent, so turning it back on sends the last three days again.
            const off = h.status !== "active";
            const [d] = await t
              .insert(webhookDelivery)
              .values({
                webhookId: h.id,
                notificationId: row.id,
                ...(off ? { status: "failed", lastError: "the webhook is turned off", finishedAt: now } : {}),
              })
              .returning({ id: webhookDelivery.id });
            if (!d || off) continue;
            await enqueue(t, {
              kind: WEBHOOK_JOB,
              payload: { deliveryId: d.id },
              dedupeKey: `webhook.deliver:${d.id}`,
              concurrencyKey: webhookConcurrencyKey(h.principalId),
              maxAttempts: WEBHOOK_MAX_ATTEMPTS,
            });
          }
        }
      }
    });
  });
  if (inserted) deps.wake?.();
  return inserted;
}

export function fanoutHandler(db: Db, deps: FanoutDeps): JobHandler {
  return {
    kind: FANOUT_JOB,
    lane: "default",
    maxAttempts: 5,
    backoff: { baseMs: 5_000, capMs: 300_000 },
    async run(payload) {
      await fanout(db, deps, payload as unknown as Payload);
    },
  };
}
