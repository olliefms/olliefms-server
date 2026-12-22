import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { COMPLIANCE_KIND } from "../compliance/store.js";
import { BUILTIN_ISSUER } from "../core/auth/directory.js";
import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { Db, Tx } from "../db/client.js";
import {
  complianceRecord,
  driver,
  type notification,
  notificationAudience,
  principal,
  trip,
} from "../db/schema/index.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import {
  type Candidate,
  type NotificationTypeName,
  notificationType,
  reaches,
  type Target,
} from "./catalog.js";

// Who might receive a notification (decision N1). Raising runs in a job, with
// nobody's token at hand, so it reads each principal's audience record: the
// scopes they held, and a device's truck, the last time they used a
// notifications route. A person's driver profile is looked up when raising.

// A record younger than this is not written again on every request.
const REFRESH_MS = 10 * 60_000;

// Called by every notifications, push and webhook route before its work. One
// upsert, skipped while the record is fresh and the scopes are the same.
export async function refreshAudience(db: Db, p: SignedIn, now = new Date()): Promise<void> {
  const scopes = [...p.scopes].sort();
  const truckId = p.kind === "device" ? p.truckId : null;
  await db
    .insert(notificationAudience)
    .values({ principalId: p.principalId, scopes, truckId, refreshedAt: now })
    .onConflictDoUpdate({
      target: notificationAudience.principalId,
      set: { scopes, truckId, refreshedAt: now },
      setWhere: sql`${notificationAudience.refreshedAt} < ${new Date(now.getTime() - REFRESH_MS)}
        or ${notificationAudience.scopes} is distinct from excluded.scopes
        or ${notificationAudience.truckId} is distinct from excluded.truck_id`,
    });
}

// Every active principal with a record newer than ttlDays, as a candidate. A
// person's scopes are cut to what they are entitled to now when the built-in
// accounts are in use. One of another issuer keeps its record's scopes.
export async function candidates(
  tx: Tx,
  opts: {
    ttlDays: number;
    now: Date;
    only?: string[];
    entitlement?: (tx: Tx, principalId: string) => Promise<readonly string[] | null>;
  },
): Promise<Candidate[]> {
  const since = new Date(opts.now.getTime() - opts.ttlDays * 86_400_000);
  const rows = await tx
    .select({
      principalId: notificationAudience.principalId,
      scopes: notificationAudience.scopes,
      truckId: notificationAudience.truckId,
      kind: principal.kind,
      issuer: principal.issuer,
    })
    .from(notificationAudience)
    .innerJoin(principal, eq(principal.id, notificationAudience.principalId))
    .where(
      and(
        eq(principal.status, "active"),
        gt(notificationAudience.refreshedAt, since),
        opts.only ? inArray(notificationAudience.principalId, opts.only) : undefined,
      ),
    );
  if (!rows.length) return [];
  const people = rows.filter((r) => r.kind !== "device").map((r) => r.principalId);
  const drivers = people.length
    ? await tx
        .select({ id: driver.id, principalId: driver.principalId })
        .from(driver)
        .where(and(inArray(driver.principalId, people), isNull(driver.archivedAt)))
    : [];
  const out: Candidate[] = [];
  for (const r of rows) {
    if (r.kind === "device") {
      if (r.truckId)
        out.push({ kind: "device", principalId: r.principalId, scopes: r.scopes, truckId: r.truckId });
      continue;
    }
    let scopes: readonly string[] = r.scopes;
    if (opts.entitlement) {
      const now = await opts.entitlement(tx, r.principalId);
      // A built-in account with no entitlement is not active (a disabled
      // service account keeps an active principal): it gets nothing.
      if (now === null && r.issuer === BUILTIN_ISSUER) continue;
      if (now !== null) scopes = r.scopes.filter((s) => now.includes(s));
    }
    const profile = drivers.find((d) => d.principalId === r.principalId)?.id;
    out.push({
      kind: "token",
      principalId: r.principalId,
      scopes,
      ...(profile ? { driverProfileId: profile } : {}),
    });
  }
  return out;
}

export type Entitlement = (tx: Tx, principalId: string) => Promise<readonly string[] | null>;

// Who a stored notification is for now, as far as delivering it needs. A new
// trip is for the crew it has now; what changed on a trip stays for the crew
// it was raised for, who may have been taken off it. The office is told apart
// by the type's scope alone.
async function targetOf(tx: Tx, n: typeof notification.$inferSelect): Promise<Target> {
  if (n.type === "trip.dispatched" && n.entityId) {
    const [t] = await tx
      .select({ driverId: trip.driverId, coDriverId: trip.coDriverId, truckId: trip.truckId })
      .from(trip)
      .where(eq(trip.id, n.entityId));
    const driverProfileIds = [t?.driverId, t?.coDriverId].filter((d): d is string => !!d);
    return { kind: "trip", owners: { driverProfileIds, truckId: t?.truckId ?? null }, who: "crew" };
  }
  if (n.type !== "compliance.expiring") return { kind: "holders" };
  if (n.entityKind === DRIVER_KIND) return { kind: "compliance", driverId: n.entityId };
  if (n.entityKind !== COMPLIANCE_KIND || !n.entityId) return { kind: "compliance", driverId: null };
  const [record] = await tx
    .select({ driverId: complianceRecord.driverId })
    .from(complianceRecord)
    .where(eq(complianceRecord.id, n.entityId));
  return { kind: "compliance", driverId: record?.driverId ?? null };
}

// The recipient's scopes now, when they would still be sent this notification:
// judged as the fanout judged them, so a role taken away since ends the tries,
// retries and resends of what was already queued. Null when not. In its own
// short transaction, which holds the owner lock in built-in mode: never call it
// in one that sends anything.
export async function stillReceives(
  db: Db,
  opts: { ttlDays: number; now: Date; entitlement?: Entitlement },
  n: typeof notification.$inferSelect,
): Promise<readonly string[] | null> {
  if (!notificationType(n.type)) return null;
  return db.transaction(async (tx) => {
    const [c] = await candidates(tx, { ...opts, only: [n.recipientPrincipalId] });
    if (!c || !hasScope(c.scopes, SCOPE.notificationsRead)) return null;
    return reaches(n.type as NotificationTypeName, await targetOf(tx, n), c) ? c.scopes : null;
  });
}
