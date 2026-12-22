import { asc, eq, inArray, or } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { document, documentLink, load, loadStop, scaleTicket, tripStop } from "../db/schema/index.js";
import { Problem } from "../http/problems.js";

// The papers behind a live invoice stay behind it: a document that reaches a
// load with one is neither archived nor purged, and no change of links takes it
// off that load (DOC8). Voiding the invoice frees it.

const inUse = (detail: string) => new Problem(409, "document-in-use", "Conflict", detail);

// The loads a document reaches through any link: the load, one of its stops, a
// trip stop serving one of its stops, a trip carrying one of its stops, or a
// scale ticket (voided or not) of such a trip.
async function loadsReached(tx: Tx, documentId: string): Promise<Set<string>> {
  const links = await tx.select().from(documentLink).where(eq(documentLink.documentId, documentId));
  const loadIds = new Set<string>();
  const loadStopIds: string[] = [];
  const tripStopIds: string[] = [];
  const tripIds: string[] = [];
  for (const l of links) {
    if (l.loadId) loadIds.add(l.loadId);
    if (l.loadStopId) loadStopIds.push(l.loadStopId);
    if (l.tripStopId) tripStopIds.push(l.tripStopId);
    if (l.tripId) tripIds.push(l.tripId);
  }
  // A scale ticket's papers go where its trip does, voided or not.
  const ticketIds = links.flatMap((l) => (l.scaleTicketId ? [l.scaleTicketId] : []));
  if (ticketIds.length > 0) {
    const tickets = await tx
      .select({ tripId: scaleTicket.tripId })
      .from(scaleTicket)
      .where(inArray(scaleTicket.id, ticketIds));
    for (const t of tickets) if (t.tripId) tripIds.push(t.tripId);
  }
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

// Those of these loads that have a live invoice. Every one of them stays share
// locked until commit, in id order: issuing an invoice locks its loads before
// it counts their documents, so an invoice issued meanwhile is either seen here
// or sees what this transaction did.
async function invoicedOf(tx: Tx, loadIds: Iterable<string>): Promise<string[]> {
  const ids = [...new Set(loadIds)];
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: load.id, invoiceId: load.invoiceId })
    .from(load)
    .where(inArray(load.id, ids))
    .orderBy(asc(load.id))
    .for("share");
  // Filtered here, not in the query: a row is locked, then read as it is now.
  return rows.filter((r) => r.invoiceId !== null).map((r) => r.id);
}

// Whether a document backs a live invoice.
export async function backsInvoice(tx: Tx, documentId: string): Promise<boolean> {
  return (await invoicedOf(tx, await loadsReached(tx, documentId))).length > 0;
}

export async function assertBacksNoInvoice(tx: Tx, documentId: string): Promise<void> {
  if (await backsInvoice(tx, documentId)) {
    throw inUse("The document backs a live invoice; void the invoice first");
  }
}

// Call before a write that may move documents (their links, or the trip of a
// scale ticket they are linked to), then the function it returns after the
// write: refused when one of them no longer reaches a load with a live invoice
// that it reached before.
export async function holdInvoiceEvidence(tx: Tx, documentIds: string[]): Promise<() => Promise<void>> {
  if (documentIds.length === 0) return async () => {};
  await tx
    .select({ id: document.id })
    .from(document)
    .where(inArray(document.id, documentIds))
    .orderBy(asc(document.id))
    .for("update");
  const reached = new Map<string, Set<string>>();
  for (const id of documentIds) reached.set(id, await loadsReached(tx, id));
  const invoiced = new Set(
    await invoicedOf(
      tx,
      [...reached.values()].flatMap((s) => [...s]),
    ),
  );
  return async () => {
    for (const [id, before] of reached) {
      const held = [...before].filter((l) => invoiced.has(l));
      if (held.length === 0) continue;
      const after = await loadsReached(tx, id);
      if (held.some((l) => !after.has(l))) {
        throw inUse(
          "The document backs a live invoice and this would take it off the invoiced load; void the invoice first",
        );
      }
    }
  };
}
