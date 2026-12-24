import { and, eq, sql } from "drizzle-orm";
import * as webpush from "web-push";
import type { NotificationsConfig } from "../config.js";
import type { Db } from "../db/client.js";
import { notification, notificationSetting, principal, pushSubscription } from "../db/schema/index.js";
import { type JobHandler, RetryableJobError } from "../jobs/runner.js";
import { type Entitlement, stillReceives } from "../notifications/audience.js";
import { PUSH_JOB, PUSH_MAX_ATTEMPTS } from "../notifications/fanout.js";
import { wordingOf } from "../notifications/wording.js";
import { pushEndpointAllowed, vapidKeys } from "./keys.js";

// One notification to one Web Push subscription (RFC 8030, encrypted per RFC
// 8291, signed with the install's VAPID key per RFC 8292).

// What a push message carries: enough to show it and open the app. Anything
// more is fetched with the app's own token.
export function pushMessage(row: typeof notification.$inferSelect) {
  const { title, body, path, urgency } = wordingOf(row);
  // The driver's own page, when path is the office's (compliance.expiring).
  const { selfPath } = row.payload;
  return {
    id: row.id,
    type: row.type,
    title,
    body,
    path,
    ...(typeof selfPath === "string" ? { selfPath } : {}),
    entityKind: row.entityKind,
    entityId: row.entityId,
    urgency,
  };
}

export type PushSender = (
  sub: { endpoint: string; keys: { p256dh: string; auth: string } },
  body: string,
  options: webpush.RequestOptions,
) => Promise<{ statusCode: number }>;

const defaultSender: PushSender = (sub, body, options) => webpush.sendNotification(sub, body, options);

const retryAfterMs = (headers: Record<string, string | string[] | undefined> | undefined) => {
  const v = headers?.["retry-after"];
  const s = Array.isArray(v) ? v[0] : v;
  const n = s === undefined ? Number.NaN : Number(s);
  return Number.isFinite(n) && n >= 0 ? n * 1000 : undefined;
};

// unlessRead: the notification arrived unread, so one read since needs no
// push. One that arrived already read (in-app turned off) is still pushed.
export type PushPayload = { notificationId: number; subscriptionId: string; unlessRead?: boolean };

// What became of one try. status is the push service's answer, when it gave
// one; reason is why nothing was sent, or what went wrong instead of an answer.
export type PushOutcome = {
  result: "sent" | "skipped" | "gone" | "refused" | "failed";
  status?: number;
  reason?: string;
  type?: string;
  urgency?: string;
  // Thrown once logged, for the job runner to retry or give up on.
  error?: Error;
};

const skipped = (reason: string, type?: string): PushOutcome => ({
  result: "skipped",
  reason,
  ...(type ? { type } : {}),
});

// A failure's code (ETIMEDOUT), never its message, which can hold the
// endpoint: whoever has that address can push to the browser. web-push gives
// its own timeout, and keys it can't encrypt for, no code.
const failureCode = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)
    ? code
    : err instanceof Error && err.message === "Socket timeout"
      ? "timed out"
      : "not sent, or no answer";
};

// The one line each try leaves in the log: ids, never the endpoint or the words.
export const pushLine = (p: PushPayload, o: PushOutcome, attempt: number) =>
  `push: notification ${p.notificationId}${o.type ? ` (${o.type})` : ""} to subscription ${p.subscriptionId}: ` +
  [
    o.result,
    ...(o.status !== undefined ? [`status ${o.status}`] : []),
    ...(o.reason ? [o.reason] : []),
    ...(o.urgency ? [`urgency ${o.urgency}`] : []),
    `try ${attempt} of ${PUSH_MAX_ATTEMPTS}`,
  ].join(", ");

export async function deliverPush(
  db: Db,
  config: NotificationsConfig,
  payload: PushPayload,
  send: PushSender = defaultSender,
  // Built-in mode: what a person is entitled to now.
  entitlement?: Entitlement,
): Promise<PushOutcome> {
  if (!config.vapidSubject) return skipped("push is off on this server");
  const [found] = await db
    .select({
      n: notification,
      sub: pushSubscription,
      wanted: sql<boolean>`coalesce(${notificationSetting.push}, true)`,
    })
    .from(notification)
    .innerJoin(pushSubscription, eq(pushSubscription.principalId, notification.recipientPrincipalId))
    .innerJoin(principal, eq(principal.id, notification.recipientPrincipalId))
    .leftJoin(
      notificationSetting,
      and(
        eq(notificationSetting.principalId, notification.recipientPrincipalId),
        eq(notificationSetting.type, notification.type),
      ),
    )
    .where(
      and(
        eq(notification.id, payload.notificationId),
        eq(pushSubscription.id, payload.subscriptionId),
        eq(principal.status, "active"),
      ),
    );
  // The subscription was removed, or the recipient disabled: nothing to send.
  if (!found) return skipped("the subscription is gone or its owner is disabled");
  const { type } = found.n;
  // Judged at each try, so also on a retry: push turned off for the type, or
  // the notification read in the app, since it was queued.
  if (!found.wanted) return skipped("push is turned off for this type", type);
  if (payload.unlessRead && found.n.readAt !== null) return skipped("already read in the app", type);
  if (!pushEndpointAllowed(found.sub.endpoint, config.pushAllowedHosts))
    return skipped("its push service is not in PUSH_ALLOWED_HOSTS", type);
  const receives = await stillReceives(
    db,
    { ttlDays: config.audienceTtlDays, now: new Date(), ...(entitlement ? { entitlement } : {}) },
    found.n,
  );
  if (!receives) return skipped("its owner no longer gets this notification", type);
  const keys = await vapidKeys(db);
  const message = pushMessage(found.n);
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  const { urgency } = message;
  let status: number;
  try {
    const answer = await send(
      { endpoint: found.sub.endpoint, keys: { p256dh: found.sub.p256dh, auth: found.sub.auth } },
      JSON.stringify(message),
      {
        vapidDetails: {
          subject: config.vapidSubject,
          publicKey: keys.publicKey,
          privateKey: keys.privateKey,
        },
        TTL: 24 * 3600,
        urgency,
        timeout: 10_000,
        ...(proxy ? { proxy } : {}),
      },
    );
    status = answer.statusCode;
  } catch (err) {
    const e = err as { statusCode?: number; headers?: Record<string, string> };
    const refusal = e.statusCode;
    const said = { type, urgency, ...(refusal !== undefined ? { status: refusal } : {}) };
    if (refusal === 404 || refusal === 410) {
      // The browser unsubscribed, or the subscription expired.
      await db.delete(pushSubscription).where(eq(pushSubscription.id, found.sub.id));
      return { result: "gone", ...said };
    }
    if (refusal === undefined || refusal === 429 || refusal >= 500) {
      const error = new RetryableJobError(
        `push service answered ${refusal ?? "nothing"}`,
        retryAfterMs(e.headers),
      );
      return {
        result: "failed",
        ...said,
        ...(refusal === undefined ? { reason: failureCode(err) } : {}),
        error,
      };
    }
    return { result: "refused", ...said, error: new Error(`push service refused the message: ${refusal}`) };
  }
  const sent: PushOutcome = { result: "sent", type, urgency, status };
  try {
    await db
      .update(pushSubscription)
      .set({ lastSuccessAt: new Date() })
      .where(eq(pushSubscription.id, found.sub.id));
  } catch {
    // It went out all the same: the outcome must say so, and nothing retries it.
    return { ...sent, reason: "last_success_at not saved" };
  }
  return sent;
}

export function pushHandler(
  db: Db,
  config: NotificationsConfig,
  send?: PushSender,
  entitlement?: Entitlement,
  log: (line: string) => void = console.log,
): JobHandler {
  return {
    kind: PUSH_JOB,
    outside: { inDemo: "skip" },
    lane: "delivery",
    maxAttempts: PUSH_MAX_ATTEMPTS,
    // 5 tries over about an hour.
    backoff: { baseMs: 60_000, capMs: 30 * 60_000 },
    async run(p, job) {
      const payload = p as PushPayload;
      const outcome = await deliverPush(db, config, payload, send, entitlement).catch(
        (error: Error): PushOutcome => ({
          result: "failed",
          reason: "an error on this server, logged with the job",
          error,
        }),
      );
      log(pushLine(payload, outcome, job.attempts));
      if (outcome.error) throw outcome.error;
    },
  };
}
