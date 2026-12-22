import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  customer,
  type DocumentType,
  document,
  documentLink,
  load,
  loadStop,
  scaleTicket,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { Problem } from "../http/problems.js";
import type { LinkRef } from "./store.js";

// Which papers a load has, and what keeps those behind a live invoice (DOC8).
//
// A document reaches a load by any link at all, and counts for it by the
// narrower rule an invoice is issued on (documentsOfLoad). One that reaches a
// load with a live invoice is neither archived nor purged, and no change of its
// links, its scale ticket or its trip takes it off that load: it goes on
// reaching it, and counting if it did. (A paper on a cancelled trip or a voided
// ticket reaches a load it no longer counts for.) Nor does a change of type, a
// ticket voided or a load added to the trip leave the load without a document
// its customer requires. Voiding the invoice frees it.

// The document types a load has: documents not archived linked to the load,
// one of its stops, a trip stop on one of its stops, a trip that carries it, or
// a scale ticket (not voided) of such a trip.
export async function documentTypesOfLoad(
  db: Pick<Tx, "select">,
  loadId: string,
): Promise<Set<DocumentType>> {
  return new Set((await documentsOfLoad(db, loadId)).map((r) => r.type));
}

// The documents themselves, oldest first, by the same links.
export async function documentsOfLoad(
  db: Pick<Tx, "select">,
  loadId: string,
): Promise<Array<{ id: string; type: DocumentType }>> {
  return (await documentsOfLoads(db, [loadId])).get(loadId) ?? [];
}

// The same for many loads at once, by load; one with no documents is left out.
export async function documentsOfLoads(
  db: Pick<Tx, "select">,
  loadIds: string[],
): Promise<Map<string, Array<{ id: string; type: DocumentType }>>> {
  const out = new Map<string, Array<{ id: string; type: DocumentType }>>();
  if (!loadIds.length) return out;
  // The stops of these loads.
  const stops = db
    .select({ id: loadStop.id, loadId: loadStop.loadId })
    .from(loadStop)
    .where(inArray(loadStop.loadId, loadIds))
    .as("stops");
  // Trip stops serving them, not skipped, on trips not cancelled.
  const tripStops = db
    .select({ id: tripStop.id, loadId: sql<string>`${stops.loadId}`.as("served_load_id") })
    .from(tripStop)
    .innerJoin(stops, eq(stops.id, tripStop.loadStopId))
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .where(and(isNull(tripStop.skippedAt), isNull(trip.cancelledAt)))
    .as("trip_stops");
  // A document linked to a whole trip counts only when that trip carries no
  // other load: on a two-load trip a POD must name its stop or load.
  const carrying = db
    .select({ id: tripStop.tripId })
    .from(tripStop)
    .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(inArray(loadStop.loadId, loadIds));
  const trips = db
    .select({
      id: tripStop.tripId,
      loadId: sql<string>`min(${loadStop.loadId}::text)::uuid`.as("only_load_id"),
    })
    .from(tripStop)
    .innerJoin(trip, eq(trip.id, tripStop.tripId))
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(and(isNull(trip.cancelledAt), inArray(tripStop.tripId, carrying)))
    .groupBy(tripStop.tripId)
    .having(
      and(
        sql`bool_or(${loadStop.loadId} is not null and ${tripStop.skippedAt} is null)`,
        sql`count(distinct ${loadStop.loadId}) = 1`,
      ),
    )
    .as("trips");
  // A document reaches a load by each of its links apart, so that each looks
  // its own index up.
  const links = [
    db
      .select({ documentId: documentLink.documentId, loadId: documentLink.loadId })
      .from(documentLink)
      .where(inArray(documentLink.loadId, loadIds)),
    db
      .select({ documentId: documentLink.documentId, loadId: stops.loadId })
      .from(documentLink)
      .innerJoin(stops, eq(stops.id, documentLink.loadStopId)),
    db
      .select({ documentId: documentLink.documentId, loadId: tripStops.loadId })
      .from(documentLink)
      .innerJoin(tripStops, eq(tripStops.id, documentLink.tripStopId)),
    db
      .select({ documentId: documentLink.documentId, loadId: trips.loadId })
      .from(documentLink)
      .innerJoin(trips, eq(trips.id, documentLink.tripId)),
    db
      .select({ documentId: documentLink.documentId, loadId: trips.loadId })
      .from(documentLink)
      .innerJoin(scaleTicket, eq(scaleTicket.id, documentLink.scaleTicketId))
      .innerJoin(trips, eq(trips.id, scaleTicket.tripId))
      .where(isNull(scaleTicket.voidedAt)),
  ];
  const reached = new Map<string, Set<string>>();
  for (const query of links) {
    for (const r of await query) {
      if (!r.loadId) continue;
      const loads = reached.get(r.documentId) ?? new Set();
      reached.set(r.documentId, loads.add(r.loadId));
    }
  }
  if (!reached.size) return out;
  const rows = await db
    .select({ id: document.id, type: document.type })
    .from(document)
    .where(and(isNull(document.archivedAt), inArray(document.id, [...reached.keys()])))
    .orderBy(asc(document.createdAt), asc(document.id));
  for (const row of rows) {
    for (const loadId of reached.get(row.id) ?? []) out.set(loadId, [...(out.get(loadId) ?? []), row]);
  }
  return out;
}

// The required types a load lacks. podFromBol: a BOL counts as the POD when
// there is no POD.
export async function missingDocuments(
  db: Pick<Tx, "select">,
  loadId: string,
  required: readonly string[],
  podFromBol: boolean,
): Promise<string[]> {
  if (required.length === 0) return [];
  return lacking(await documentTypesOfLoad(db, loadId), required, podFromBol);
}

export const lacking = (have: ReadonlySet<DocumentType>, required: readonly string[], podFromBol: boolean) =>
  required.filter((t) => !(have.has(t as DocumentType) || (t === "pod" && podFromBol && have.has("bol"))));

const inUse = (detail: string) => new Problem(409, "document-in-use", "Conflict", detail);

const TAKEN_OFF =
  "The document backs a live invoice and this would take it off the invoiced load; link it to the load as well, or void the invoice first";

const linksOf = async (tx: Tx, documentId: string): Promise<LinkRef[]> =>
  (await tx.select().from(documentLink).where(eq(documentLink.documentId, documentId))).flatMap((l) => [
    ...(l.loadId ? [{ kind: "load" as const, id: l.loadId }] : []),
    ...(l.loadStopId ? [{ kind: "loadStop" as const, id: l.loadStopId }] : []),
    ...(l.tripId ? [{ kind: "trip" as const, id: l.tripId }] : []),
    ...(l.tripStopId ? [{ kind: "tripStop" as const, id: l.tripStopId }] : []),
    ...(l.scaleTicketId ? [{ kind: "scaleTicket" as const, id: l.scaleTicketId }] : []),
  ]);

const idsOf = (links: LinkRef[], kind: LinkRef["kind"]) =>
  links.filter((l) => l.kind === kind).map((l) => l.id);

// The trips of these scale tickets, voided or not: a ticket's papers go where
// its trip does.
async function tripsOfTickets(tx: Tx, ticketIds: string[]): Promise<string[]> {
  if (ticketIds.length === 0) return [];
  const rows = await tx
    .select({ tripId: scaleTicket.tripId })
    .from(scaleTicket)
    .where(inArray(scaleTicket.id, ticketIds));
  return rows.flatMap((r) => (r.tripId ? [r.tripId] : []));
}

// The loads these links reach: the load, one of its stops, a trip stop serving
// one of its stops, a trip carrying one, or a scale ticket of such a trip.
async function loadsReached(tx: Tx, links: LinkRef[]): Promise<Set<string>> {
  const loadIds = new Set(idsOf(links, "load"));
  const loadStopIds = idsOf(links, "loadStop");
  const tripStopIds = idsOf(links, "tripStop");
  const tripIds = [...idsOf(links, "trip"), ...(await tripsOfTickets(tx, idsOf(links, "scaleTicket")))];
  if (tripStopIds.length > 0 || tripIds.length > 0) {
    const served = await tx
      .select({ loadStopId: tripStop.loadStopId })
      .from(tripStop)
      .where(
        or(
          tripStopIds.length > 0 ? inArray(tripStop.id, tripStopIds) : undefined,
          tripIds.length > 0 ? inArray(tripStop.tripId, tripIds) : undefined,
        ),
      );
    for (const s of served) if (s.loadStopId) loadStopIds.push(s.loadStopId);
  }
  if (loadStopIds.length > 0) {
    const stops = await tx
      .select({ loadId: loadStop.loadId })
      .from(loadStop)
      .where(inArray(loadStop.id, loadStopIds));
    for (const s of stops) loadIds.add(s.loadId);
  }
  return loadIds;
}

// Whether a document backs a live invoice. Takes no lock: for a purge, whose
// documents are archived already, so no invoice being issued counts them.
export async function backsInvoice(tx: Tx, documentId: string): Promise<boolean> {
  const ids = [...(await loadsReached(tx, await linksOf(tx, documentId)))];
  if (ids.length === 0) return false;
  const rows = await tx
    .select({ id: load.id })
    .from(load)
    .where(and(inArray(load.id, ids), isNotNull(load.invoiceId)))
    .limit(1);
  return rows.length > 0;
}

// Locks these loads until commit, in id order as every writer does, and
// returns those with a live invoice. Issuing one locks its loads before it
// counts their documents, so an invoice issued meanwhile is either seen here or
// sees what this transaction did; two changes to one load's papers take turns.
async function lockInvoiced(tx: Tx, loadIds: Iterable<string>): Promise<string[]> {
  const ids = [...new Set(loadIds)];
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: load.id, invoiceId: load.invoiceId })
    .from(load)
    .where(inArray(load.id, ids))
    .orderBy(asc(load.id))
    .for("no key update");
  // Filtered here, not in the query: a row is locked, then read as it is now.
  return rows.filter((r) => r.invoiceId !== null).map((r) => r.id);
}

export async function assertBacksNoInvoice(tx: Tx, documentId: string): Promise<void> {
  if ((await lockInvoiced(tx, await loadsReached(tx, await linksOf(tx, documentId)))).length > 0) {
    throw inUse("The document backs a live invoice; void the invoice first");
  }
}

// Documents linked to a trip, its stops or its scale tickets.
export async function papersOfTrip(tx: Tx, tripId: string): Promise<string[]> {
  const stops = tx.select({ id: tripStop.id }).from(tripStop).where(eq(tripStop.tripId, tripId));
  const tickets = tx.select({ id: scaleTicket.id }).from(scaleTicket).where(eq(scaleTicket.tripId, tripId));
  const rows = await tx
    .selectDistinct({ id: documentLink.documentId })
    .from(documentLink)
    .where(
      or(
        eq(documentLink.tripId, tripId),
        inArray(documentLink.tripStopId, stops),
        inArray(documentLink.scaleTicketId, tickets),
      ),
    );
  return rows.map((r) => r.id);
}

// How a load stands: the documents that count for it, and which of those its
// customer requires it lacks.
async function standing(tx: Tx, loadId: string) {
  const counted = new Set((await documentsOfLoad(tx, loadId)).map((d) => d.id));
  const [row] = await tx
    .select({ required: customer.requiredDocuments, podFromBol: customer.podFromBol })
    .from(load)
    .innerJoin(customer, eq(customer.id, load.customerId))
    .where(eq(load.id, loadId));
  const missing = row ? await missingDocuments(tx, loadId, row.required, row.podFromBol) : [];
  return { counted, missing };
}

// Call before a write that may move documents or change what they are: their
// links or type, the trip of a scale ticket they are linked to, or a trip
// deleted from under them. `next` is
// what they will name, locked here before any load (trips, then loads, as trip
// writes do). Then call the function it returns after the write: it refuses
// one that takes papers off a live invoice. Archived documents count for
// nothing and are left out.
export async function holdInvoiceEvidence(
  tx: Tx,
  documentIds: string[],
  next: {
    links?: LinkRef[];
    tripId?: string | null | undefined;
    // Loads the caller locks next: taken here with the papers', in one order.
    loadIds?: Iterable<string>;
    // The papers keep their links (a ticket voided, a load added to the trip):
    // only one the customer requires must go on counting.
    requiredOnly?: boolean;
  } = {},
): Promise<() => Promise<void>> {
  const links = next.links ?? [];
  const ticketIds = idsOf(links, "scaleTicket");
  if (ticketIds.length > 0) {
    await tx
      .select({ id: scaleTicket.id })
      .from(scaleTicket)
      .where(inArray(scaleTicket.id, ticketIds))
      .orderBy(asc(scaleTicket.id))
      .for("key share");
  }
  const stopIds = idsOf(links, "tripStop");
  const stopTrips = stopIds.length
    ? await tx.select({ id: tripStop.tripId }).from(tripStop).where(inArray(tripStop.id, stopIds))
    : [];
  const tripIds = [
    ...idsOf(links, "trip"),
    ...stopTrips.map((r) => r.id),
    ...(await tripsOfTickets(tx, ticketIds)),
    ...(next.tripId ? [next.tripId] : []),
  ];
  if (tripIds.length > 0) {
    await tx
      .select({ id: trip.id })
      .from(trip)
      .where(inArray(trip.id, tripIds))
      .orderBy(asc(trip.id))
      .for("key share");
  }
  const live = documentIds.length
    ? await tx
        .select({ id: document.id })
        .from(document)
        .where(and(inArray(document.id, documentIds), isNull(document.archivedAt)))
    : [];
  const reached = new Map<string, Set<string>>();
  for (const { id } of live) reached.set(id, await loadsReached(tx, await linksOf(tx, id)));
  const invoiced = await lockInvoiced(tx, [
    ...[...reached.values()].flatMap((ids) => [...ids]),
    ...(await loadsReached(tx, links)),
    ...(next.loadIds ?? []),
  ]);
  const before = new Map<string, Awaited<ReturnType<typeof standing>>>();
  for (const id of invoiced) before.set(id, await standing(tx, id));
  return async () => {
    if (invoiced.length === 0) return;
    for (const [id, was] of reached) {
      const now = await loadsReached(tx, await linksOf(tx, id));
      if (invoiced.some((l) => was.has(l) && !now.has(l))) throw inUse(TAKEN_OFF);
    }
    for (const [loadId, was] of before) {
      const now = await standing(tx, loadId);
      if (!next.requiredOnly && live.some(({ id }) => was.counted.has(id) && !now.counted.has(id)))
        throw inUse(TAKEN_OFF);
      if (now.missing.some((t) => !was.missing.includes(t))) {
        throw inUse(
          "The customer requires this document for a load with a live invoice; link it to the load itself, or void the invoice first",
        );
      }
    }
  };
}
