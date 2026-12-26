import { and, asc, count, desc, eq, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { webhook, webhookDelivery } from "../db/schema/index.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { enqueue } from "../jobs/queue.js";
import { WEBHOOK_JOB, WEBHOOK_MAX_ATTEMPTS, webhookPlaces } from "../notifications/fanout.js";
import { newSecret } from "./sign.js";

// Every write to webhook and webhook_delivery outside the delivery job
// (deliver.ts). A webhook is never deleted: removing one marks it deleted, so
// its delivery log stays until the log is pruned.

export type WebhookRow = typeof webhook.$inferSelect;
export type DeliveryRow = typeof webhookDelivery.$inferSelect;

export const MAX_WEBHOOKS = 10;
// How far back re-enabling a webhook sends again what it missed.
export const RESEND_WINDOW_MS = 3 * 86_400_000;

const tooMany = () =>
  new Problem(409, "too-many-webhooks", "Too Many Webhooks", `at most ${MAX_WEBHOOKS} webhooks per caller`);

// One writer at a time per owner, so the count holds.
const lockOwner = (tx: Tx, principalId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`webhook:${principalId}`}))`);

export async function createWebhook(
  tx: Tx,
  p: SignedIn,
  input: { url: string; description: string | null; types: string[] | null },
): Promise<WebhookRow> {
  await lockOwner(tx, p.principalId);
  const [n] = await tx
    .select({ n: count() })
    .from(webhook)
    .where(and(eq(webhook.principalId, p.principalId), isNull(webhook.deletedAt)));
  if ((n?.n ?? 0) >= MAX_WEBHOOKS) throw tooMany();
  const [row] = await tx
    .insert(webhook)
    .values({
      principalId: p.principalId,
      url: input.url,
      description: input.description,
      types: input.types,
      scopes: [...p.scopes].sort(),
      secret: newSecret(),
      createdBy: p.principalId,
    })
    .returning();
  if (!row) throw new Error("createWebhook: insert returned no row");
  return row;
}

export async function findWebhook(db: Pick<Db, "select">, id: string): Promise<WebhookRow | undefined> {
  const [row] = await db
    .select()
    .from(webhook)
    .where(and(eq(webhook.id, id), isNull(webhook.deletedAt)));
  return row;
}

export async function listWebhooks(
  db: Pick<Db, "select">,
  q: Paging & { principalId?: string; after?: string },
): Promise<Listed<WebhookRow>> {
  const filters = and(
    isNull(webhook.deletedAt),
    q.principalId ? eq(webhook.principalId, q.principalId) : undefined,
  );
  const rows = await db
    .select()
    .from(webhook)
    .where(and(filters, q.after ? gt(webhook.id, q.after) : undefined))
    .orderBy(asc(webhook.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, webhook, filters) };
}

const lockWebhook = async (tx: Tx, id: string) => {
  const [row] = await tx
    .select()
    .from(webhook)
    .where(and(eq(webhook.id, id), isNull(webhook.deletedAt)))
    .for("update");
  return row;
};

export type WebhookPatch = {
  url?: string | undefined;
  description?: string | null | undefined;
  types?: string[] | null | undefined;
  enabled?: boolean | undefined;
  // Why it was turned off, when enabled is false. Its owner by default.
  disabledReason?: string | undefined;
};

// Changes only what the patch names. Turning a webhook back on sends again
// what it missed in the last three days. A new URL keeps the secret.
export async function updateWebhook(
  tx: Tx,
  id: string,
  patch: WebhookPatch,
  may: (row: WebhookRow) => boolean,
  now = new Date(),
): Promise<WebhookRow | undefined> {
  const before = await lockWebhook(tx, id);
  if (!before || !may(before)) return undefined;
  const set: Partial<WebhookRow> = {};
  if (patch.url !== undefined) set.url = patch.url;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.types !== undefined) set.types = patch.types;
  const enabling = patch.enabled === true && before.status === "disabled";
  if (enabling)
    Object.assign(set, { status: "active", disabledAt: null, disabledReason: null, failedInRow: 0 });
  if (patch.enabled === false && before.status === "active")
    Object.assign(set, {
      status: "disabled",
      disabledAt: now,
      disabledReason: patch.disabledReason ?? "turned off by its owner",
    });
  if (!Object.keys(set).length) return before;
  const [row] = await tx.update(webhook).set(set).where(eq(webhook.id, id)).returning();
  if (enabling) await resendMissed(tx, before, now);
  return row;
}

async function resendMissed(tx: Tx, hook: WebhookRow, now: Date) {
  const missed = await tx
    .update(webhookDelivery)
    .set({ status: "pending", finishedAt: null })
    .where(
      and(
        eq(webhookDelivery.webhookId, hook.id),
        eq(webhookDelivery.status, "failed"),
        gt(webhookDelivery.createdAt, new Date(now.getTime() - RESEND_WINDOW_MS)),
      ),
    )
    .returning({ id: webhookDelivery.id });
  for (const d of missed) await queueDelivery(tx, d.id, hook);
}

const queueDelivery = (tx: Tx, deliveryId: string, hook: WebhookRow) =>
  enqueue(tx, {
    kind: WEBHOOK_JOB,
    payload: { deliveryId },
    dedupeKey: `webhook.deliver:${deliveryId}`,
    concurrency: webhookPlaces(hook),
    maxAttempts: WEBHOOK_MAX_ATTEMPTS,
  });

export async function deleteWebhook(tx: Tx, id: string, may: (row: WebhookRow) => boolean, now = new Date()) {
  const before = await lockWebhook(tx, id);
  if (!before || !may(before)) return false;
  await tx.update(webhook).set({ deletedAt: now, status: "disabled" }).where(eq(webhook.id, id));
  return true;
}

// A new secret. The old one still signs for 24 hours, so a receiver can be
// changed over without missing a delivery.
export async function rotateSecret(tx: Tx, id: string, may: (row: WebhookRow) => boolean, now = new Date()) {
  const before = await lockWebhook(tx, id);
  if (!before || !may(before)) return undefined;
  const [row] = await tx
    .update(webhook)
    .set({
      secret: newSecret(),
      previousSecret: before.secret,
      previousExpiresAt: new Date(now.getTime() + 86_400_000),
    })
    .where(eq(webhook.id, id))
    .returning();
  return row;
}

// A test delivery, with no notification behind it. One waits per webhook at
// most: asked again meanwhile, that one is sent now.
export async function pingWebhook(tx: Tx, id: string, may: (row: WebhookRow) => boolean) {
  const before = await lockWebhook(tx, id);
  if (!before || !may(before)) return undefined;
  const [waiting] = await tx
    .select()
    .from(webhookDelivery)
    .where(
      and(
        eq(webhookDelivery.webhookId, id),
        isNull(webhookDelivery.notificationId),
        eq(webhookDelivery.status, "pending"),
      ),
    )
    .orderBy(desc(webhookDelivery.id))
    .limit(1);
  const d =
    waiting ??
    (await tx.insert(webhookDelivery).values({ webhookId: id, notificationId: null }).returning())[0];
  if (!d) throw new Error("pingWebhook: insert returned no row");
  await queueDelivery(tx, d.id, before);
  return d;
}

export async function listDeliveries(
  db: Pick<Db, "select">,
  webhookId: string,
  q: Paging & { before?: string; status?: string },
): Promise<Listed<DeliveryRow>> {
  const filters = and(
    eq(webhookDelivery.webhookId, webhookId),
    q.status ? eq(webhookDelivery.status, q.status as DeliveryRow["status"]) : undefined,
  );
  const rows = await db
    .select()
    .from(webhookDelivery)
    .where(and(filters, q.before ? lt(webhookDelivery.id, q.before) : undefined))
    .orderBy(desc(webhookDelivery.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, webhookDelivery, filters) };
}

// Sends one delivery again now, whatever became of it.
export async function retryDelivery(
  tx: Tx,
  webhookId: string,
  deliveryId: string,
  may: (row: WebhookRow) => boolean,
): Promise<DeliveryRow | undefined> {
  const hook = await lockWebhook(tx, webhookId);
  if (!hook || !may(hook)) return undefined;
  const [d] = await tx
    .update(webhookDelivery)
    .set({ status: "pending", finishedAt: null })
    .where(and(eq(webhookDelivery.id, deliveryId), eq(webhookDelivery.webhookId, webhookId)))
    .returning();
  if (!d) return undefined;
  await queueDelivery(tx, d.id, hook);
  return d;
}

// Deletes delivery log rows older than the retention, and notifications older
// than theirs (0 keeps them).
export async function pruneDeliveryLog(db: Db, olderThan: Date) {
  const gone = await db
    .delete(webhookDelivery)
    .where(
      and(
        lt(webhookDelivery.createdAt, olderThan),
        inArray(webhookDelivery.status, ["succeeded", "failed", "skipped"]),
      ),
    )
    .returning({ id: webhookDelivery.id });
  return gone.length;
}
