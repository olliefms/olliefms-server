import {
  and,
  asc,
  eq,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  blob,
  customer,
  type DocumentMediaType,
  type DocumentType,
  document,
  documentLink,
  documentPage,
  driver,
  LINK_KINDS,
  type LinkKind,
  load,
  loadStop,
  trailer,
  trip,
  tripStop,
  truck,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { Problem } from "../http/problems.js";
import { carriedBy } from "../trips/coverage.js";

// Every write to the document tables, and their reads. A document is one
// paper with one or more pages; each page names bytes in the blob store by
// their SHA-256. Bytes are written to the store before this is called, so a
// page never names bytes that are missing. Documents are archived, never
// deleted.

export const DOCUMENT_KIND = "document" as const;

export type DocumentRow = typeof document.$inferSelect;
export type PageRow = typeof documentPage.$inferSelect & { size: number; mediaType: DocumentMediaType };
export type LinkRef = { kind: LinkKind; id: string };

export type DocumentRecord = DocumentRow & { pages: PageRow[]; links: LinkRef[] };

export type NewPage = { sha256: string; size: number; mediaType: DocumentMediaType; filename: string | null };

export type DocumentInput = {
  type: DocumentType;
  title?: string | null | undefined;
  notes?: string | null | undefined;
  expiresOn?: string | null | undefined;
  tags?: string[] | undefined;
  links?: LinkRef[] | undefined;
};

const COLUMN: Record<LinkKind, keyof typeof documentLink.$inferInsert> = {
  load: "loadId",
  loadStop: "loadStopId",
  trip: "tripId",
  tripStop: "tripStopId",
  driver: "driverId",
  truck: "truckId",
  trailer: "trailerId",
  customer: "customerId",
};

const badLink = (detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path: "links", message: detail }],
  });

function linkOf(row: typeof documentLink.$inferSelect): LinkRef {
  for (const kind of LINK_KINDS) {
    const id = row[COLUMN[kind] as keyof typeof row] as string | null;
    if (id) return { kind, id };
  }
  throw new Error("document_link row names no record");
}

const dedupeLinks = (links: LinkRef[]) => {
  const seen = new Set<string>();
  return links.filter((l) => {
    const key = `${l.kind}:${l.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

// Each linked record must exist. Archived drivers, trucks, trailers and
// customers can still carry documents (their history does).
async function checkLinks(tx: Tx, links: LinkRef[]) {
  const tables = {
    load: [load, load.id],
    loadStop: [loadStop, loadStop.id],
    trip: [trip, trip.id],
    tripStop: [tripStop, tripStop.id],
    driver: [driver, driver.id],
    truck: [truck, truck.id],
    trailer: [trailer, trailer.id],
    customer: [customer, customer.id],
  } as const;
  for (const kind of LINK_KINDS) {
    const ids = links.filter((l) => l.kind === kind).map((l) => l.id);
    if (ids.length === 0) continue;
    const [table, idColumn] = tables[kind];
    const found = await tx.select({ id: idColumn }).from(table).where(inArray(idColumn, ids));
    const have = new Set(found.map((r) => r.id));
    const missing = ids.find((id) => !have.has(id));
    if (missing) throw badLink(`No ${kind} ${missing}`);
  }
}

async function insertLinks(tx: Tx, documentId: string, links: LinkRef[]) {
  if (links.length === 0) return;
  await tx.insert(documentLink).values(links.map((l) => ({ documentId, [COLUMN[l.kind]]: l.id })));
}

// The trips a link reaches: a trip or trip stop names one; a load or load
// stop reaches every trip that carries its load (not cancelled, on a stop not
// skipped), as a driver's load reach does.
export async function tripsOfLinks(
  db: Pick<Tx, "select">,
  links: LinkRef[],
): Promise<{ driverId: string | null; coDriverId: string | null; truckId: string | null }[]> {
  const tripIds = links.filter((l) => l.kind === "trip").map((l) => l.id);
  const tripStopIds = links.filter((l) => l.kind === "tripStop").map((l) => l.id);
  const loadIds = links.filter((l) => l.kind === "load").map((l) => l.id);
  const loadStopIds = links.filter((l) => l.kind === "loadStop").map((l) => l.id);
  const crew = { driverId: trip.driverId, coDriverId: trip.coDriverId, truckId: trip.truckId };
  const out: { driverId: string | null; coDriverId: string | null; truckId: string | null }[] = [];
  if (tripIds.length || tripStopIds.length) {
    out.push(
      ...(await db
        .select(crew)
        .from(trip)
        .where(
          and(
            isNull(trip.cancelledAt),
            or(
              tripIds.length ? inArray(trip.id, tripIds) : undefined,
              tripStopIds.length
                ? inArray(
                    trip.id,
                    db
                      .select({ id: tripStop.tripId })
                      .from(tripStop)
                      .where(inArray(tripStop.id, tripStopIds)),
                  )
                : undefined,
            ),
          ),
        )),
    );
  }
  if (loadIds.length || loadStopIds.length) {
    const loads = db
      .select({ id: loadStop.loadId })
      .from(loadStop)
      .where(
        or(
          loadIds.length ? inArray(loadStop.loadId, loadIds) : undefined,
          loadStopIds.length ? inArray(loadStop.id, loadStopIds) : undefined,
        ),
      );
    out.push(
      ...(await db
        .select(crew)
        .from(tripStop)
        .innerJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
        .innerJoin(trip, eq(trip.id, tripStop.tripId))
        .where(and(inArray(loadStop.loadId, loads), isNull(trip.cancelledAt), isNull(tripStop.skippedAt)))),
    );
  }
  return out;
}

// Creates a document with its pages and links, as the actor. may judges the
// resolved links before anything is written (a driver may link only to its
// own trips). The blob rows are written here; their bytes are already stored.
export async function createDocument(
  tx: Tx,
  actor: SignedIn,
  input: DocumentInput,
  pages: NewPage[],
  may: (links: LinkRef[]) => Promise<boolean>,
  now = new Date(),
): Promise<DocumentRecord> {
  if (pages.length === 0) throw new Error("createDocument: no pages");
  const links = dedupeLinks(input.links ?? []);
  await checkLinks(tx, links);
  if (!(await may(links))) {
    throw new Problem(
      403,
      "forbidden",
      "Forbidden",
      "A document may be linked only to the caller's own trips",
    );
  }
  await tx
    .insert(blob)
    .values(pages.map((p) => ({ sha256: p.sha256, size: p.size, mediaType: p.mediaType })))
    .onConflictDoNothing();
  const onBehalfOf = actor.kind === "device" ? await rosterAt(tx, actor.truckId, now) : null;
  const [created] = await tx
    .insert(document)
    .values({
      type: input.type,
      title: input.title ?? null,
      notes: input.notes ?? null,
      expiresOn: input.expiresOn ?? null,
      tags: input.tags ?? [],
      uploadedBy: actor.principalId,
      onBehalfOf,
    })
    .returning();
  if (!created) throw new Error("createDocument: insert returned no row");
  await tx.insert(documentPage).values(
    pages.map((p, i) => ({
      documentId: created.id,
      position: i + 1,
      sha256: p.sha256,
      filename: p.filename,
    })),
  );
  await insertLinks(tx, created.id, links);
  writeEvent(tx, {
    type: `${DOCUMENT_KIND}.created`,
    entityKind: DOCUMENT_KIND,
    entityId: created.id,
    actor,
    payload: {
      type: created.type,
      pages: pages.length,
      links,
      ...(onBehalfOf ? { onBehalfOf, ...(onBehalfOf.length ? {} : { unattributed: true }) } : {}),
    },
  });
  const record = await findDocument(tx, created.id);
  if (!record) throw new Error("document vanished");
  return record;
}

export type DocumentPatch = Partial<DocumentInput>;

// Changes exactly the fields named; links, when given, replace the list.
// Undefined when there is no such document or may refuses it.
export async function updateDocument(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: DocumentPatch,
  may: (before: DocumentRecord, links: LinkRef[]) => Promise<boolean>,
): Promise<DocumentRecord | undefined> {
  const [locked] = await tx
    .select({ id: document.id })
    .from(document)
    .where(eq(document.id, id))
    .for("update");
  if (!locked) return undefined;
  const before = await findDocument(tx, id);
  if (!before) return undefined;
  const links = patch.links ? dedupeLinks(patch.links) : before.links;
  if (patch.links) await checkLinks(tx, links);
  if (!(await may(before, links))) return undefined;
  const set: Partial<typeof document.$inferInsert> = {};
  const changed: string[] = [];
  const old: Record<string, unknown> = {};
  const now: Record<string, unknown> = {};
  for (const key of ["type", "title", "notes", "expiresOn", "tags"] as const) {
    if (patch[key] === undefined) continue;
    const value = key === "tags" ? (patch.tags ?? []) : (patch[key] ?? null);
    if (JSON.stringify(value) === JSON.stringify(before[key])) continue;
    (set as Record<string, unknown>)[key] = value;
    changed.push(key);
    old[key] = before[key];
    now[key] = value;
  }
  const linkKey = (l: LinkRef) => `${l.kind}:${l.id}`;
  const linksChanged =
    patch.links !== undefined &&
    JSON.stringify(links.map(linkKey).sort()) !== JSON.stringify(before.links.map(linkKey).sort());
  if (changed.length === 0 && !linksChanged) return before;
  if (changed.length) await tx.update(document).set(set).where(eq(document.id, id));
  else await tx.update(document).set({ updatedAt: new Date() }).where(eq(document.id, id));
  if (linksChanged) {
    await tx.delete(documentLink).where(eq(documentLink.documentId, id));
    await insertLinks(tx, id, links);
    changed.push("links");
    old.links = before.links;
    now.links = links;
  }
  writeEvent(tx, {
    type: `${DOCUMENT_KIND}.updated`,
    entityKind: DOCUMENT_KIND,
    entityId: id,
    actor,
    payload: { type: patch.type ?? before.type, changed, before: old, after: now },
  });
  return findDocument(tx, id);
}

// Whether a document backs a live invoice: it is linked to a load, or one of
// its stops, that has one.
async function backsInvoice(tx: Tx, id: string): Promise<boolean> {
  const rows = await tx
    .select({ one: sql`1` })
    .from(documentLink)
    .leftJoin(loadStop, eq(loadStop.id, documentLink.loadStopId))
    .innerJoin(load, eq(load.id, sql`coalesce(${documentLink.loadId}, ${loadStop.loadId})`))
    .where(and(eq(documentLink.documentId, id), isNotNull(load.invoiceId)))
    .limit(1);
  return rows.length > 0;
}

// Archives a document: it leaves lists and reads, keeps its links and bytes.
// Refused while it backs a live invoice (409 document-in-use). may judges the
// locked record. Undefined when there is no such document (or may refuses).
export async function archiveDocument(
  tx: Tx,
  actor: SignedIn,
  id: string,
  may: (row: DocumentRecord) => Promise<boolean>,
): Promise<"archived" | "already" | undefined> {
  const [locked] = await tx.select().from(document).where(eq(document.id, id)).for("update");
  if (!locked) return undefined;
  const record = await findDocument(tx, id);
  if (!record || !(await may(record))) return undefined;
  if (locked.archivedAt) return "already";
  if (await backsInvoice(tx, id)) {
    throw new Problem(
      409,
      "document-in-use",
      "Conflict",
      "The document backs a live invoice; void the invoice first",
    );
  }
  await tx
    .update(document)
    .set({ archivedAt: new Date(), archivedBy: actor.principalId })
    .where(eq(document.id, id));
  writeEvent(tx, {
    type: `${DOCUMENT_KIND}.archived`,
    entityKind: DOCUMENT_KIND,
    entityId: id,
    actor,
    payload: { type: locked.type },
  });
  return "archived";
}

const pageColumns = {
  id: documentPage.id,
  documentId: documentPage.documentId,
  position: documentPage.position,
  sha256: documentPage.sha256,
  filename: documentPage.filename,
  createdAt: documentPage.createdAt,
  size: blob.size,
  mediaType: blob.mediaType,
};

async function withChildren(db: Pick<Tx, "select">, rows: DocumentRow[]): Promise<DocumentRecord[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const pages = await db
    .select(pageColumns)
    .from(documentPage)
    .innerJoin(blob, eq(blob.sha256, documentPage.sha256))
    .where(inArray(documentPage.documentId, ids))
    .orderBy(asc(documentPage.documentId), asc(documentPage.position));
  const links = await db
    .select()
    .from(documentLink)
    .where(inArray(documentLink.documentId, ids))
    .orderBy(asc(documentLink.id));
  return rows.map((r) => ({
    ...r,
    pages: pages.filter((p) => p.documentId === r.id),
    links: links.filter((l) => l.documentId === r.id).map(linkOf),
  }));
}

export async function findDocument(db: Pick<Tx, "select">, id: string): Promise<DocumentRecord | undefined> {
  const rows = await db.select().from(document).where(eq(document.id, id));
  const [record] = await withChildren(db, rows);
  return record;
}

// A caller's own documents, as SQL on document.id: one it uploaded, or one
// linked to a trip of its own (as a driver, or a truck device's truck), or to
// a load such a trip carries.
export function ownDocuments(
  db: Pick<Tx, "select">,
  who: { driverId: string; principalId: string } | { truckId: string; principalId: string },
): SQL {
  const crew =
    "driverId" in who
      ? or(eq(trip.driverId, who.driverId), eq(trip.coDriverId, who.driverId))
      : eq(trip.truckId, who.truckId);
  const carrier = "driverId" in who ? { driverId: who.driverId } : { truckId: who.truckId };
  const viaTrip = db
    .select({ id: documentLink.documentId })
    .from(documentLink)
    .leftJoin(tripStop, eq(tripStop.id, documentLink.tripStopId))
    .innerJoin(trip, eq(trip.id, sql`coalesce(${documentLink.tripId}, ${tripStop.tripId})`))
    .where(and(isNull(trip.cancelledAt), crew));
  const linkedLoad = sql`coalesce(${documentLink.loadId}, (select ${loadStop.loadId} from ${loadStop} where ${loadStop.id} = ${documentLink.loadStopId}))`;
  const viaLoad = db
    .select({ id: documentLink.documentId })
    .from(documentLink)
    .where(
      and(
        or(isNotNull(documentLink.loadId), isNotNull(documentLink.loadStopId)),
        carriedBy(db, linkedLoad, carrier),
      ),
    );
  return or(
    eq(document.uploadedBy, who.principalId),
    inArray(document.id, viaTrip),
    inArray(document.id, viaLoad),
  ) as SQL;
}

export type DocumentQuery = {
  limit: number;
  after?: string | undefined;
  type?: DocumentType | undefined;
  link?: LinkRef | undefined;
  tag?: string | undefined;
  q?: string | undefined;
  archived?: boolean | undefined;
  // Leave out types (money documents for a caller without rates:read).
  hiddenTypes?: readonly DocumentType[] | undefined;
  // Only the caller's own documents (ownDocuments), or none.
  own?: SQL | "none" | undefined;
};

// Oldest first, by id.
export async function listDocuments(db: Pick<Tx, "select">, q: DocumentQuery): Promise<DocumentRecord[]> {
  if (q.own === "none") return [];
  const rows = await db
    .select()
    .from(document)
    .where(
      and(
        q.own,
        q.archived ? isNotNull(document.archivedAt) : isNull(document.archivedAt),
        q.type ? eq(document.type, q.type) : undefined,
        q.hiddenTypes?.length ? notInArray(document.type, [...q.hiddenTypes]) : undefined,
        q.link
          ? inArray(
              document.id,
              db
                .select({ id: documentLink.documentId })
                .from(documentLink)
                .where(eq(documentLink[COLUMN[q.link.kind] as "loadId"], q.link.id)),
            )
          : undefined,
        q.tag ? sql`${document.tags} @> array[${q.tag}]::text[]` : undefined,
        q.q ? ilike(document.title, `%${q.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`) : undefined,
        q.after ? gt(document.id, q.after) : undefined,
      ),
    )
    .orderBy(asc(document.id))
    .limit(q.limit + 1);
  return withChildren(db, rows);
}

// Whether one document is among the caller's own (ownDocuments).
export async function isOwnDocument(db: Pick<Tx, "select">, id: string, own: SQL): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(document)
    .where(and(eq(document.id, id), own));
  return rows.length > 0;
}
