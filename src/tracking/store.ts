import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import {
  customerTracking,
  customerTrackingContact,
  load,
  loadTracking,
  type TrackingLinkKind,
  trackingLink,
  trackingWebhook,
} from "../db/schema/index.js";
import { featureOn } from "../features/store.js";
import { tenantTunables } from "../tenancy/settings.js";
import { loadDeliveredAt } from "../trips/coverage.js";
import { takeSnapshot } from "./updates.js";

// Who a load's tracking is shared with, and whether it is shared now
// (decisions B5 to B8, B17; docs/STATE_MACHINES.md section 37). The only code
// that writes customer_tracking, customer_tracking_contact, load_tracking and
// tracking_link. Each write runs in its caller's transaction.

export type LinkRow = typeof trackingLink.$inferSelect;
export type ContactRow = typeof customerTrackingContact.$inferSelect;
export type LoadSwitches = { enabled: boolean; precise: boolean; updatedAt: Date | null };
export type CustomerDefaults = { share: boolean; precise: boolean };

// What a link answers now. active: the page shows the load. paused: the load's
// tracking is switched off (B17), and turning it on again brings the link
// back. revoked and expired are for good (B8).
export const LINK_STATES = ["active", "paused", "revoked", "expired"] as const;
export type LinkState = (typeof LINK_STATES)[number];

export const TOKEN_PREFIX = "olltr_";
export const TOKEN_PATTERN = /^olltr_[A-Za-z0-9_-]{43}$/;
export const newToken = () => `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;

const DAY_MS = 86_400_000;

// ---- customer defaults ----

export async function customerDefaults(
  db: Pick<Db, "select">,
  customerId: string,
): Promise<CustomerDefaults> {
  const [row] = await db.select().from(customerTracking).where(eq(customerTracking.customerId, customerId));
  return { share: row?.shareDefault ?? false, precise: row?.preciseDefault ?? false };
}

export async function setCustomerDefaults(
  tx: Tx,
  customerId: string,
  patch: { share?: boolean | undefined; precise?: boolean | undefined },
): Promise<CustomerDefaults> {
  const now = await customerDefaults(tx, customerId);
  const next = { share: patch.share ?? now.share, precise: patch.precise ?? now.precise };
  await tx
    .insert(customerTracking)
    .values({ customerId, shareDefault: next.share, preciseDefault: next.precise })
    .onConflictDoUpdate({
      target: customerTracking.customerId,
      set: { shareDefault: next.share, preciseDefault: next.precise, updatedAt: new Date() },
    });
  return next;
}

export const listContacts = (db: Pick<Db, "select">, customerId: string, archived = false) =>
  db
    .select()
    .from(customerTrackingContact)
    .where(
      and(
        eq(customerTrackingContact.customerId, customerId),
        archived ? undefined : isNull(customerTrackingContact.archivedAt),
      ),
    )
    .orderBy(asc(customerTrackingContact.createdAt), asc(customerTrackingContact.id));

export type RecipientInput = { kind: TrackingLinkKind; label: string; email?: string | null | undefined };

const emailOf = (r: RecipientInput) => (r.kind === "email" ? (r.email ?? "").trim().toLowerCase() : null);

export async function addContact(
  tx: Tx,
  actor: SignedIn,
  customerId: string,
  input: RecipientInput,
): Promise<ContactRow> {
  const [row] = await tx
    .insert(customerTrackingContact)
    .values({
      customerId,
      kind: input.kind,
      label: input.label,
      email: emailOf(input),
      createdBy: actor.principalId,
    })
    .returning();
  if (!row) throw new Error("addContact: insert returned no row");
  return row;
}

// Archived, never deleted: links copied from it keep naming it. Links already
// on loads are not touched.
export async function archiveContact(tx: Tx, customerId: string, id: string): Promise<boolean> {
  const gone = await tx
    .update(customerTrackingContact)
    .set({ archivedAt: new Date() })
    .where(
      and(
        eq(customerTrackingContact.id, id),
        eq(customerTrackingContact.customerId, customerId),
        isNull(customerTrackingContact.archivedAt),
      ),
    )
    .returning({ id: customerTrackingContact.id });
  return gone.length > 0;
}

// ---- a load's tracking ----

export async function loadSwitches(db: Pick<Db, "select">, loadId: string): Promise<LoadSwitches> {
  const [row] = await db.select().from(loadTracking).where(eq(loadTracking.loadId, loadId));
  return {
    enabled: row?.enabled ?? false,
    precise: row?.precise ?? false,
    updatedAt: row?.updatedAt ?? null,
  };
}

export async function setLoadSwitches(
  tx: Tx,
  actor: SignedIn | null,
  loadId: string,
  patch: { enabled?: boolean | undefined; precise?: boolean | undefined },
): Promise<LoadSwitches> {
  const now = await loadSwitches(tx, loadId);
  const enabled = patch.enabled ?? now.enabled;
  // Turned on: what the load is now is the baseline for pushed updates.
  if (enabled && !now.enabled) await takeSnapshot(tx, loadId);
  const precise = patch.precise ?? now.precise;
  const [row] = await tx
    .insert(loadTracking)
    .values({ loadId, enabled, precise, updatedBy: actor?.principalId ?? null })
    .onConflictDoUpdate({
      target: loadTracking.loadId,
      set: { enabled, precise, updatedBy: actor?.principalId ?? null, updatedAt: new Date() },
    })
    .returning();
  return { enabled, precise, updatedAt: row?.updatedAt ?? new Date() };
}

export async function addLink(
  tx: Tx,
  actor: SignedIn | null,
  loadId: string,
  input: RecipientInput,
  contactId: string | null = null,
): Promise<LinkRow> {
  const [row] = await tx
    .insert(trackingLink)
    .values({
      loadId,
      kind: input.kind,
      label: input.label,
      email: emailOf(input),
      token: newToken(),
      contactId,
      createdBy: actor?.principalId ?? null,
    })
    .returning();
  if (!row) throw new Error("addLink: insert returned no row");
  return row;
}

// When a load is created, or moves to another customer (B5, B17): the
// customer's switches and one link per active contact. On a move, the links
// copied from the old customer's contacts are revoked and the switches are
// left as the office set them.
export async function seedFromCustomer(
  tx: Tx,
  actor: SignedIn,
  loadId: string,
  customerId: string,
  moved: boolean,
): Promise<void> {
  if (moved) {
    const gone = await tx
      .update(trackingLink)
      .set({ revokedAt: new Date(), revokedBy: actor.principalId })
      .where(
        and(
          eq(trackingLink.loadId, loadId),
          isNull(trackingLink.revokedAt),
          sql`${trackingLink.contactId} is not null`,
        ),
      )
      .returning({ id: trackingLink.id });
    await revokeSignups(
      tx,
      actor,
      gone.map((g) => g.id),
    );
  } else {
    const d = await customerDefaults(tx, customerId);
    if (d.share || d.precise)
      await setLoadSwitches(tx, actor, loadId, { enabled: d.share, precise: d.precise });
  }
  for (const c of await listContacts(tx, customerId)) {
    await addLink(tx, actor, loadId, { kind: c.kind, label: c.label, email: c.email }, c.id);
  }
}

export const listLinks = (db: Pick<Db, "select">, loadId: string) =>
  db
    .select()
    .from(trackingLink)
    .where(eq(trackingLink.loadId, loadId))
    .orderBy(asc(trackingLink.createdAt), asc(trackingLink.id));

export async function findLink(db: Pick<Db, "select">, loadId: string, id: string) {
  const [row] = await db
    .select()
    .from(trackingLink)
    .where(and(eq(trackingLink.id, id), eq(trackingLink.loadId, loadId)));
  return row;
}

export async function revokeLink(
  tx: Tx,
  actor: SignedIn,
  loadId: string,
  id: string,
): Promise<LinkRow | undefined> {
  const [row] = await tx
    .update(trackingLink)
    .set({ revokedAt: new Date(), revokedBy: actor.principalId })
    .where(and(eq(trackingLink.id, id), eq(trackingLink.loadId, loadId), isNull(trackingLink.revokedAt)))
    .returning();
  if (row) await revokeSignups(tx, actor, [row.id]);
  return row ?? (await findLink(tx, loadId, id));
}

// What was signed up on revoked links' pages goes with them: their email
// links are revoked and their webhooks deleted, and so on down.
async function revokeSignups(tx: Tx, actor: SignedIn, ids: string[]): Promise<void> {
  let from = ids;
  while (from.length) {
    const now = new Date();
    await tx
      .update(trackingWebhook)
      .set({ deletedAt: now })
      .where(and(inArray(trackingWebhook.sourceLinkId, from), isNull(trackingWebhook.deletedAt)));
    const next = await tx
      .update(trackingLink)
      .set({ revokedAt: now, revokedBy: actor.principalId })
      .where(and(inArray(trackingLink.sourceLinkId, from), isNull(trackingLink.revokedAt)))
      .returning({ id: trackingLink.id });
    from = next.map((n) => n.id);
  }
}

export async function setLinkPreferences(
  tx: Tx,
  id: string,
  patch: { updateTypes?: string[] | null | undefined; positionMinutes?: number | null | undefined },
): Promise<LinkRow> {
  const set: Partial<LinkRow> = {};
  if (patch.updateTypes !== undefined) set.updateTypes = patch.updateTypes;
  if (patch.positionMinutes !== undefined) set.positionMinutes = patch.positionMinutes;
  const [row] = Object.keys(set).length
    ? await tx.update(trackingLink).set(set).where(eq(trackingLink.id, id)).returning()
    : await tx.select().from(trackingLink).where(eq(trackingLink.id, id));
  if (!row) throw new Error("setLinkPreferences: the link is gone");
  return row;
}

export async function linkByToken(db: Pick<Db, "select">, token: string): Promise<LinkRow | undefined> {
  if (!TOKEN_PATTERN.test(token)) return undefined;
  const [row] = await db.select().from(trackingLink).where(eq(trackingLink.token, token));
  return row;
}

// An open of the page or the JSON, counted at most once a minute per link.
export async function noteOpen(db: Pick<Db, "update">, id: string): Promise<void> {
  await db
    .update(trackingLink)
    .set({ openCount: sql`${trackingLink.openCount} + 1`, lastOpenedAt: new Date() })
    .where(
      and(
        eq(trackingLink.id, id),
        sql`(${trackingLink.lastOpenedAt} is null or ${trackingLink.lastOpenedAt} < now() - interval '1 minute')`,
      ),
    );
}

export async function noteSent(tx: Tx, id: string): Promise<void> {
  await tx.update(trackingLink).set({ lastSentAt: new Date() }).where(eq(trackingLink.id, id));
}

// The holder of an email link asked for no more email about this load (B4).
export async function unsubscribe(db: Pick<Db, "update">, id: string): Promise<void> {
  await db
    .update(trackingLink)
    .set({ unsubscribedAt: new Date() })
    .where(and(eq(trackingLink.id, id), isNull(trackingLink.unsubscribedAt)));
}

// ---- what a link answers now (B8) ----

export type LoadFacts = {
  cancelled: boolean;
  enabled: boolean;
  deliveredAt: Date | null;
};

export type Lifetime = { expireAfterDeliveryDays: number; maxDays: number };

export function linkState(link: LinkRow, facts: LoadFacts, life: Lifetime, now = new Date()): LinkState {
  if (link.revokedAt) return "revoked";
  if (facts.cancelled) return "expired";
  if (now.getTime() >= link.createdAt.getTime() + life.maxDays * DAY_MS) return "expired";
  if (
    facts.deliveredAt &&
    now.getTime() >= facts.deliveredAt.getTime() + life.expireAfterDeliveryDays * DAY_MS
  )
    return "expired";
  return facts.enabled ? "active" : "paused";
}

// When a link stops working for good, unless revoked first: the earlier of its
// cap and the end of the days after delivery. Null while neither is known
// (never: the cap always is), or once revoked.
export function linkExpiresAt(link: LinkRow, facts: LoadFacts, life: Lifetime): Date | null {
  if (link.revokedAt) return null;
  const cap = link.createdAt.getTime() + life.maxDays * DAY_MS;
  const afterDelivery = facts.deliveredAt
    ? facts.deliveredAt.getTime() + life.expireAfterDeliveryDays * DAY_MS
    : Number.POSITIVE_INFINITY;
  return new Date(Math.min(cap, afterDelivery));
}

export async function loadFacts(db: Pick<Db, "select">, loadId: string): Promise<LoadFacts | undefined> {
  const [row] = await db.select({ cancelledAt: load.cancelledAt }).from(load).where(eq(load.id, loadId));
  if (!row) return undefined;
  const switches = await loadSwitches(db, loadId);
  return {
    cancelled: row.cancelledAt !== null,
    // Paused, not gone, while the whole company has tracking off.
    enabled: switches.enabled && (await featureOn(db, "tracking")),
    deliveredAt: await loadDeliveredAt(db, loadId),
  };
}

export async function lifetime(db: Pick<Db, "select">): Promise<Lifetime> {
  const t = await tenantTunables(db);
  return { expireAfterDeliveryDays: t.trackingExpireAfterDeliveryDays, maxDays: t.trackingMaxDays };
}

// ---- page sign-ups (src/tracking/signup.ts) ----

// An email link made by someone holding source: used once confirmed.
export async function addSignupLink(
  tx: Tx,
  source: LinkRow,
  email: string,
  confirmHash: string,
  expiresAt: Date,
): Promise<LinkRow> {
  const [row] = await tx
    .insert(trackingLink)
    .values({
      loadId: source.loadId,
      kind: "email",
      label: "Signed up on the tracking page",
      email,
      token: newToken(),
      sourceLinkId: source.id,
      confirmHash,
      confirmExpiresAt: expiresAt,
      confirmSentAt: new Date(),
    })
    .returning();
  if (!row) throw new Error("addSignupLink: insert returned no row");
  return row;
}

// The sign-ups on source's page, not revoked: email links and webhooks.
export async function signupsOf(db: Pick<Db, "select">, sourceId: string) {
  const links = await db
    .select()
    .from(trackingLink)
    .where(
      and(
        eq(trackingLink.sourceLinkId, sourceId),
        eq(trackingLink.kind, "email"),
        isNull(trackingLink.revokedAt),
      ),
    );
  const hooks = await db
    .select()
    .from(trackingWebhook)
    .where(and(eq(trackingWebhook.sourceLinkId, sourceId), isNull(trackingWebhook.deletedAt)));
  return { links, hooks };
}

export async function renewConfirmation(tx: Tx, id: string, confirmHash: string, expiresAt: Date) {
  await tx
    .update(trackingLink)
    .set({ confirmHash, confirmExpiresAt: expiresAt, confirmSentAt: new Date(), unsubscribedAt: null })
    .where(eq(trackingLink.id, id));
}

// True when the code was this link's and still current; the link is used
// from then on.
export async function confirmSignup(
  db: Pick<Db, "update">,
  id: string,
  confirmHash: string,
): Promise<boolean> {
  const done = await db
    .update(trackingLink)
    .set({ confirmHash: null, confirmExpiresAt: null, confirmedAt: new Date() })
    .where(
      and(
        eq(trackingLink.id, id),
        eq(trackingLink.confirmHash, confirmHash),
        sql`${trackingLink.confirmExpiresAt} > now()`,
        isNull(trackingLink.revokedAt),
      ),
    )
    .returning({ id: trackingLink.id });
  return done.length > 0;
}

// Sign-ups never confirmed: gone a day after their code expired.
export async function pruneUnconfirmed(db: Pick<Db, "delete">, now: Date): Promise<void> {
  await db
    .delete(trackingLink)
    .where(
      and(
        isNotNull(trackingLink.confirmHash),
        isNull(trackingLink.confirmedAt),
        lt(trackingLink.confirmExpiresAt, new Date(now.getTime() - DAY_MS)),
      ),
    );
}
