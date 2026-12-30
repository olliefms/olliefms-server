import { and, desc, eq, inArray, isNull, lte, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { carrierLease, carrierLeaseTruck, customer } from "../db/schema/index.js";

// Which carrier a truck runs under on a day: the one question every reader of
// leases asks (docs/design/leases.md). Its answer is worked out when asked and
// never stored on the truck.

export type LeasedTo = {
  leaseId: string;
  carrierId: string;
  carrierName: string;
  // The last day the truck is on it, as far as it is known.
  endsOn: string | null;
};

// The lease, and the truck on it, on `day`. For queries that join the two.
export const onLease = (day: string): SQL =>
  and(
    isNull(carrierLease.archivedAt),
    lte(carrierLease.startsOn, day),
    or(isNull(carrierLease.endsOn), sql`${carrierLease.endsOn} >= ${day}::date`),
    lte(carrierLeaseTruck.addedOn, day),
    or(isNull(carrierLeaseTruck.removedOn), sql`${carrierLeaseTruck.removedOn} > ${day}::date`),
  ) as SQL;

// By truck; one on no lease that day is left out. A truck is on one at a time.
export async function leasedTo(
  db: Pick<Tx, "select">,
  truckIds: string[],
  day: string,
): Promise<Map<string, LeasedTo>> {
  if (!truckIds.length) return new Map();
  const rows = await db
    .select({
      truckId: carrierLeaseTruck.truckId,
      leaseId: carrierLease.id,
      carrierId: carrierLease.carrierId,
      carrierName: customer.name,
      endsOn: sql<string | null>`least(${carrierLease.endsOn}, ${carrierLeaseTruck.removedOn} - 1)::text`,
    })
    .from(carrierLeaseTruck)
    .innerJoin(carrierLease, eq(carrierLease.id, carrierLeaseTruck.leaseId))
    .innerJoin(customer, eq(customer.id, carrierLease.carrierId))
    .where(and(inArray(carrierLeaseTruck.truckId, truckIds), onLease(day)));
  return new Map(rows.map(({ truckId, ...lease }) => [truckId, lease]));
}

export const carrierOf = async (db: Pick<Tx, "select">, truckId: string | null, day: string) =>
  truckId ? ((await leasedTo(db, [truckId], day)).get(truckId) ?? null) : null;

// The last lease the truck was on that was over before `day`. An archived one
// was a mistake and doesn't count.
export async function lastLease(
  db: Pick<Tx, "select">,
  truckId: string,
  day: string,
): Promise<{ carrierName: string; endedOn: string } | null> {
  const ended = sql<string>`least(${carrierLease.endsOn}, ${carrierLeaseTruck.removedOn} - 1)`;
  const [row] = await db
    .select({ carrierName: customer.name, endedOn: sql<string>`${ended}::text` })
    .from(carrierLeaseTruck)
    .innerJoin(carrierLease, eq(carrierLease.id, carrierLeaseTruck.leaseId))
    .innerJoin(customer, eq(customer.id, carrierLease.carrierId))
    .where(
      and(
        eq(carrierLeaseTruck.truckId, truckId),
        isNull(carrierLease.archivedAt),
        sql`${ended} < ${day}::date`,
        sql`${ended} >= greatest(${carrierLease.startsOn}, ${carrierLeaseTruck.addedOn})`,
      ),
    )
    .orderBy(desc(ended))
    .limit(1);
  return row ?? null;
}
