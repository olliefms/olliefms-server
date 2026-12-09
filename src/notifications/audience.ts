import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { driver, notificationAudience, principal } from "../db/schema/index.js";
import type { Candidate } from "./catalog.js";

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
// accounts are in use (entitlement answers null for one it does not know,
// which then keeps its record's scopes).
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
