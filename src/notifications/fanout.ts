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
import { notificationType, reaches, type Target } from "./catalog.js";
import { FANOUT_JOB, type Raised } from "./raise.js";

export const PUSH_JOB = "push.deliver";
export const WEBHOOK_JOB = "webhook.deliver";
export const PUSH_MAX_ATTEMPTS = 5;
export const WEBHOOK_MAX_ATTEMPTS = 8;
// One owner's webhooks share their places in the delivery lane.
export const webhookPlaces = (hook: { id: string; principalId: string }) => ({
  group: `webhook:${hook.principalId}`,
  key: hook.id,
});

type Payload = Raised & { eventId: number | null };

export type FanoutDeps = {
  config: NotificationsConfig;
  // Built-in mode: what a person is entitled to now.
  entitlement?: (tx: Tx, principalId: string) => Promise<readonly string[] | null>;
  now?: () => Date;
  // Where the push lines go; console.log unless given.
  log?: (line: string) => void;
  // Tells the runner that delivery jobs were queued.
  wake?: () => void;
};

// The webhook may carry this type: one of the type's scopes was granted to the
// token that registered it.
export const webhookCarries = (def: { scopes: readonly Scope[] }, scopes: readonly string[]) =>
  def.scopes.some((s: Scope) => hasScope(scopes, s));

// Works out who gets a raised notification and inserts one row each, then
// queues its push messages and webhook deliveries. The rows go in at commit
// under the events lock like any notification, so their ids commit in order.
// Safe to repeat: a recipient who already has the notification (the same
// key) gets nothing more.
export async function fanout(db: Db, deps: FanoutDeps, n: Payload): Promise<number> {
  const def = notificationType(n.type);
  if (!def) throw new Error(`fanout: unknown notification type ${n.type}`);
  const now = deps.now?.() ?? new Date();
  const cfg = deps.config;
  let inserted = 0;
  const lines: string[] = [];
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
    const reached = found.filter(
      (c) => hasScope(c.scopes, SCOPE.notificationsRead) && reaches(n.type, target, c),
    );
    const recipients = reached.map((c) => c.principalId);
    // selfPath is the driver's own page: only the driver it is about gets it.
    const { selfPath, ...rest } = n.data;
    const about = new Set(
      reached
        .filter(
          (c) => target.kind === "compliance" && c.kind === "token" && c.driverProfileId === target.driverId,
        )
        .map((c) => c.principalId),
    );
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
            payload: selfPath === undefined || about.has(principalId) ? n.data : rest,
            causeEventId: n.eventId,
            dedupeKey: n.key,
            // In-app turned off: it arrives already read, for push and webhooks only.
            readAt: wants.inApp ? null : now,
          })
          .onConflictDoNothing({ target: [notification.recipientPrincipalId, notification.dedupeKey] })
          .returning({ id: notification.id });
        if (!row) continue;
        inserted++;
        const mine = subs.filter((x) => x.principalId === principalId);
        // Where a push that never came was lost: here, or on its way
        // (src/push/deliver.ts logs each try).
        if (cfg.vapidSubject) {
          const what = !wants.push
            ? "not pushed, push is turned off for this type"
            : mine.length
              ? `queued for ${mine.length} subscription${mine.length === 1 ? "" : "s"}`
              : "not pushed, no subscription is registered";
          lines.push(`push: notification ${row.id} (${n.type}) for principal ${principalId}: ${what}`);
        }
        if (wants.push) {
          for (const sub of mine) {
            await enqueue(t, {
              kind: PUSH_JOB,
              payload: { notificationId: row.id, subscriptionId: sub.id, unlessRead: wants.inApp },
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
              concurrency: webhookPlaces(h),
              maxAttempts: WEBHOOK_MAX_ATTEMPTS,
            });
          }
        }
      }
    });
  });
  const log = deps.log ?? console.log;
  for (const line of lines) log(line);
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
