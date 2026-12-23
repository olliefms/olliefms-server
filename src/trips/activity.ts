import { and, countDistinct, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { trip, tripStop } from "../db/schema/index.js";

// How many of the current tenant's trucks ran from `from` up to, not
// including, `to`: each arrived at or departed from a stop then. The stops'
// actual times decide and not the trip's status, so a trip nobody closed does
// not keep a parked truck counted. A trip's stops all count for the truck it
// has now: which truck made a stop isn't kept.
//
// The tenant is named besides row-level security: a wrong count is a wrong
// bill, and a database role that bypasses it would count every tenant's.
export async function trucksThatRan(tx: Tx, from: Date, to: Date): Promise<number> {
  const during = (time: typeof tripStop.actualArrival | typeof tripStop.actualDeparture) =>
    and(gte(time, from), lt(time, to));
  const [row] = await tx
    .select({ trucks: countDistinct(trip.truckId) })
    .from(trip)
    .innerJoin(tripStop, eq(tripStop.tripId, trip.id))
    .where(
      and(
        sql`${trip}.tenant_id = ollie_current_tenant()`,
        isNull(trip.cancelledAt),
        or(during(tripStop.actualArrival), during(tripStop.actualDeparture)),
      ),
    );
  return row?.trucks ?? 0;
}
