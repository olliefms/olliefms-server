import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { trip, tripStop } from "../db/schema/index.js";

// The driver's dispatched trips in the window, and when each began and ended for them.
export async function tripSpans(db: Pick<Tx, "select">, driverId: string, since: Date, now: Date) {
  const ended = sql`coalesce(${trip.deliveredAt}, ${trip.completedAt}, ${trip.cancelledAt})`;
  const rows = await db
    .select({
      id: trip.id,
      truckId: trip.truckId,
      createdAt: trip.createdAt,
      crewSince: trip.crewSince,
      dispatchedAt: trip.dispatchedAt,
      deliveredAt: trip.deliveredAt,
      completedAt: trip.completedAt,
      cancelledAt: trip.cancelledAt,
      firstIn: sql<
        string | null
      >`(select min(s.actual_arrival) from ${tripStop} s where s.trip_id = ${trip}.id)`,
    })
    .from(trip)
    .where(
      and(
        or(eq(trip.driverId, driverId), eq(trip.coDriverId, driverId)),
        isNotNull(trip.dispatchedAt),
        or(sql`${ended} is null`, sql`${ended} > ${since.toISOString()}`),
      ),
    );
  return rows.map((t) => {
    const dispatched = (t.dispatchedAt as Date).getTime();
    const first = t.firstIn ? new Date(t.firstIn).getTime() : dispatched;
    // Put on it later: from then. Dispatched only on paper, after the fact:
    // from its first stop.
    const joined = t.crewSince.getTime() > t.createdAt.getTime() + 60_000;
    return {
      id: t.id,
      truckId: t.truckId,
      from: joined ? Math.max(dispatched, t.crewSince.getTime()) : Math.min(dispatched, first),
      to: (t.deliveredAt ?? t.completedAt ?? t.cancelledAt ?? now).getTime(),
    };
  });
}
