import { and, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { scaleTicket, trip } from "../db/schema/index.js";

// Which scale tickets are a caller's own (SC8), as SQL on scale_ticket. Read
// by the ticket store and the document store, so it imports neither. The same
// rule on a record in hand is canReadTicket (src/policy/scaleTickets.ts).

// A driver's: tickets they weighed, or a tablet entered while they were
// seated, and those of their trips. A device's: its truck's.
export function ownTickets(
  db: Pick<Tx, "select">,
  who: { driverId: string } | { truckId: string },
): SQL | undefined {
  if ("truckId" in who) return eq(scaleTicket.truckId, who.truckId);
  const trips = db
    .select({ id: trip.id })
    .from(trip)
    .where(or(eq(trip.driverId, who.driverId), eq(trip.coDriverId, who.driverId)));
  return or(
    eq(scaleTicket.driverId, who.driverId),
    sql`${scaleTicket.onBehalfOf} @> array[${who.driverId}]::uuid[]`,
    inArray(scaleTicket.tripId, trips),
  );
}

// The live tickets of trips given as a subquery of their ids.
export const ticketsOfTrips = (db: Pick<Tx, "select">, trips: Parameters<typeof inArray>[1]) =>
  db
    .select({ id: scaleTicket.id })
    .from(scaleTicket)
    .where(and(isNull(scaleTicket.voidedAt), inArray(scaleTicket.tripId, trips as never)));
