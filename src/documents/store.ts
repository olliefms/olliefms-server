import {
  and,
  asc,
  eq,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { rosterAt } from "../assets/store.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { tenantLockPart } from "../db/locks.js";
import {
  AUDIENCE_KINDS,
  type AudienceKind,
  blob,
  carrierLease,
  complianceRecord,
  customer,
  type DocumentMediaType,
  type DocumentType,
  document,
  documentAccess,
  documentAudience,
  documentLink,
  documentPage,
  driver,
  expense,
  facilityTip,
  LINK_KINDS,
  type LinkKind,
  load,
  loadStop,
  maintenanceDefect,
  maintenanceRecord,
  scaleTicket,
  terminal,
  trailer,
  trailerHitch,
  trip,
  tripStop,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { writeEvent } from "../events/journal.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { containing } from "../http/listFilters.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import {
  byDay,
  byInstant,
  naturally,
  type Place,
  type SortFields,
  sortedBy,
  sorting,
} from "../http/sorting.js";
import { ownTickets } from "../scaleTickets/reach.js";
import { carriedBy } from "../trips/coverage.js";
import { isNamed } from "./about.js";
import { assertBacksNoInvoice, backsInvoice, holdInvoiceEvidence } from "./evidence.js";

// Every write to the document tables, and their reads. A document is one
// paper with one or more pages; each page names bytes in the blob store by
// their SHA-256. Bytes are written to the store before this is called, so a
// page never names bytes that are missing. Documents are archived, never
// deleted.

export const DOCUMENT_KIND = "document" as const;

export type DocumentRow = typeof document.$inferSelect;
export type PageRow = Omit<typeof documentPage.$inferSelect, "tenantId"> & {
  size: number;
  mediaType: DocumentMediaType;
};
export type LinkRef = { kind: LinkKind; id: string };

// allDrivers carries no id.
export type AudienceRef = { kind: AudienceKind; id?: string | undefined };

export type DocumentRecord = DocumentRow & { pages: PageRow[]; links: LinkRef[]; audience: AudienceRef[] };

export type NewPage = { sha256: string; size: number; mediaType: DocumentMediaType; filename: string | null };

export type DocumentInput = {
  type: DocumentType;
  title?: string | null | undefined;
  notes?: string | null | undefined;
  expiresOn?: string | null | undefined;
  tags?: string[] | undefined;
  links?: LinkRef[] | undefined;
  audience?: AudienceRef[] | undefined;
};

const AUDIENCE_COLUMN = {
  driver: "driverId",
  terminal: "terminalId",
  truck: "truckId",
  trailer: "trailerId",
} as const;

const audienceKey = (a: AudienceRef) => (a.kind === "allDrivers" ? "allDrivers" : `${a.kind}:${a.id}`);
// Once each, and the id alone: a client may send back the names it was shown.
const dedupeAudience = (list: AudienceRef[]) => [
  ...new Map(
    list.map((a): [string, AudienceRef] => [
      audienceKey(a),
      a.kind === "allDrivers" ? { kind: a.kind } : { kind: a.kind, id: a.id },
    ]),
  ).values(),
];

function audienceOf(row: typeof documentAudience.$inferSelect): AudienceRef {
  if (row.allDrivers) return { kind: "allDrivers" };
  for (const kind of AUDIENCE_KINDS) {
    if (kind === "allDrivers") continue;
    const id = row[AUDIENCE_COLUMN[kind]];
    if (id) return { kind, id };
  }
  throw new Error("document_audience row names no audience");
}

async function checkAudience(tx: Tx, list: AudienceRef[]) {
  const tables = {
    driver: [driver, driver.id],
    terminal: [terminal, terminal.id],
    truck: [truck, truck.id],
    trailer: [trailer, trailer.id],
  } as const;
  for (const kind of [DRIVER_KIND, "terminal", "truck", "trailer"] as const) {
    const ids = list.filter((a) => a.kind === kind).map((a) => a.id as string);
    if (ids.length === 0) continue;
    const [table, idColumn] = tables[kind];
    const found = await tx.select({ id: idColumn }).from(table).where(inArray(idColumn, ids));
    const have = new Set(found.map((r) => r.id));
    const missing = ids.find((id) => !have.has(id));
    if (missing) {
      throw new Problem(422, "audience-unavailable", "Unprocessable Content", `No ${kind} ${missing}`, {
        errors: [{ path: "audience", message: `No ${kind} ${missing}` }],
      });
    }
  }
}

async function insertAudience(tx: Tx, documentId: string, list: AudienceRef[]) {
  if (list.length === 0) return;
  await tx
    .insert(documentAudience)
    .values(
      list.map((a) =>
        a.kind === "allDrivers"
          ? { documentId, allDrivers: true }
          : { documentId, [AUDIENCE_COLUMN[a.kind]]: a.id },
      ),
    );
}

const COLUMN: Record<LinkKind, keyof typeof documentLink.$inferInsert> = {
  load: "loadId",
  loadStop: "loadStopId",
  trip: "tripId",
  tripStop: "tripStopId",
  driver: "driverId",
  truck: "truckId",
  trailer: "trailerId",
  customer: "customerId",
  expense: "expenseId",
  maintenance: "maintenanceId",
  defect: "defectId",
  complianceRecord: "complianceRecordId",
  scaleTicket: "scaleTicketId",
  facilityTip: "facilityTipId",
  lease: "leaseId",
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
    expense: [expense, expense.id],
    maintenance: [maintenanceRecord, maintenanceRecord.id],
    defect: [maintenanceDefect, maintenanceDefect.id],
    complianceRecord: [complianceRecord, complianceRecord.id],
    scaleTicket: [scaleTicket, scaleTicket.id],
    facilityTip: [facilityTip, facilityTip.id],
    lease: [carrierLease, carrierLease.id],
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
// The checks a new document must pass before anything is written: its links
// and audience name real records, and may allows them. The upload route runs
// this before it writes any bytes, and createDocument again under its lock.
export async function checkNewDocument(
  tx: Pick<Tx, "select">,
  input: DocumentInput,
  may: (links: LinkRef[]) => Promise<boolean>,
): Promise<{ links: LinkRef[]; audience: AudienceRef[] }> {
  const links = dedupeLinks(input.links ?? []);
  const audience = dedupeAudience(input.audience ?? []);
  await checkLinks(tx as Tx, links);
  await checkAudience(tx as Tx, audience);
  if (!(await may(links))) {
    throw new Problem(
      403,
      "forbidden",
      "Forbidden",
      "A document may be linked only to the caller's own trips",
    );
  }
  return { links, audience };
}

// One advisory lock per file, keyed by its SHA-256 (the two-key form, so it
// never meets the single-key locks named elsewhere). A write that names a file
// takes it shared, until commit; `document purge` takes it exclusive while it
// checks that no row names the file and deletes it. So a purge deletes a file
// either before an upload's rows commit, and the upload then finds it gone and
// writes it again, or not at all.
export const BLOB_LOCK = 0x6f6c6c62;
export async function lockBlob(tx: Pick<Tx, "execute">, sha256: string, shared: boolean) {
  await (shared
    ? tx.execute(sql`select pg_advisory_xact_lock_shared(${BLOB_LOCK}::int, ${tenantLockPart(sha256)})`)
    : tx.execute(sql`select pg_advisory_xact_lock(${BLOB_LOCK}::int, ${tenantLockPart(sha256)})`));
}

export async function createDocument(
  tx: Tx,
  actor: SignedIn,
  input: DocumentInput,
  pages: NewPage[],
  may: (links: LinkRef[]) => Promise<boolean>,
  now = new Date(),
): Promise<DocumentRecord> {
  if (pages.length === 0) throw new Error("createDocument: no pages");
  const { links, audience } = await checkNewDocument(tx, input, may);
  for (const sha of [...new Set(pages.map((p) => p.sha256))].sort()) await lockBlob(tx, sha, true);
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
  await insertAudience(tx, created.id, audience);
  writeEvent(tx, {
    type: `${DOCUMENT_KIND}.created`,
    entityKind: DOCUMENT_KIND,
    entityId: created.id,
    actor,
    payload: {
      type: created.type,
      pages: pages.length,
      links,
      ...(audience.length ? { audience } : {}),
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
  const audience = patch.audience ? dedupeAudience(patch.audience) : before.audience;
  if (patch.audience) await checkAudience(tx, audience);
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
  const audienceChanged =
    patch.audience !== undefined &&
    JSON.stringify(audience.map(audienceKey).sort()) !==
      JSON.stringify(before.audience.map(audienceKey).sort());
  if (changed.length === 0 && !linksChanged && !audienceChanged) return before;
  const evidenceHeld =
    linksChanged || changed.includes("type")
      ? await holdInvoiceEvidence(tx, [id], { links: linksChanged ? links : [] })
      : async () => {};
  if (changed.length) await tx.update(document).set(set).where(eq(document.id, id));
  else await tx.update(document).set({ updatedAt: new Date() }).where(eq(document.id, id));
  if (linksChanged) {
    await tx.delete(documentLink).where(eq(documentLink.documentId, id));
    await insertLinks(tx, id, links);
    changed.push("links");
    old.links = before.links;
    now.links = links;
  }
  await evidenceHeld();
  if (audienceChanged) {
    await tx.delete(documentAudience).where(eq(documentAudience.documentId, id));
    await insertAudience(tx, id, audience);
    changed.push("audience");
    old.audience = before.audience;
    now.audience = audience;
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

// Archives a document: it leaves the lists (office callers still read it by id
// or with ?archived=true; :self callers no longer see it), keeps its links and
// bytes.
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
  await assertBacksNoInvoice(tx, id);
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
    .innerJoin(blob, and(eq(blob.tenantId, documentPage.tenantId), eq(blob.sha256, documentPage.sha256)))
    .where(inArray(documentPage.documentId, ids))
    .orderBy(asc(documentPage.documentId), asc(documentPage.position));
  const links = await db
    .select()
    .from(documentLink)
    .where(inArray(documentLink.documentId, ids))
    .orderBy(asc(documentLink.id));
  const audiences = await db
    .select()
    .from(documentAudience)
    .where(inArray(documentAudience.documentId, ids))
    .orderBy(asc(documentAudience.id));
  return rows.map((r) => ({
    ...r,
    pages: pages.filter((p) => p.documentId === r.id),
    links: links.filter((l) => l.documentId === r.id).map(linkOf),
    audience: audiences.filter((a) => a.documentId === r.id).map(audienceOf),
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
  // Driver resources: the trucks the caller sits in now (a device: its own),
  // the trailers they pull now, the drivers in them and their terminals.
  const trucks =
    "driverId" in who
      ? db
          .select({ id: truckSeat.truckId })
          .from(truckSeat)
          .where(and(eq(truckSeat.driverId, who.driverId), isNull(truckSeat.unseatedAt)))
      : null;
  const truckIs = (
    column: typeof documentAudience.truckId | typeof trailerHitch.truckId | typeof maintenanceDefect.truckId,
  ) => (trucks ? inArray(column, trucks) : eq(column, (who as { truckId: string }).truckId));
  const trailers = db
    .select({ id: trailerHitch.trailerId })
    .from(trailerHitch)
    .where(and(isNull(trailerHitch.droppedAt), truckIs(trailerHitch.truckId)));
  const seated =
    "driverId" in who
      ? null
      : db
          .select({ id: truckSeat.driverId })
          .from(truckSeat)
          .where(and(eq(truckSeat.truckId, who.truckId), isNull(truckSeat.unseatedAt)));
  const driverIs = seated
    ? inArray(documentAudience.driverId, seated)
    : eq(documentAudience.driverId, (who as { driverId: string }).driverId);
  const terminals = db
    .select({ id: driver.terminalId })
    .from(driver)
    .where(seated ? inArray(driver.id, seated) : eq(driver.id, (who as { driverId: string }).driverId));
  const viaAudience = db
    .select({ id: documentAudience.documentId })
    .from(documentAudience)
    .where(
      or(
        eq(documentAudience.allDrivers, true),
        driverIs,
        inArray(documentAudience.terminalId, terminals),
        truckIs(documentAudience.truckId),
        inArray(documentAudience.trailerId, trailers),
      ),
    );
  // A driver sees the receipts behind their own expenses.
  const viaExpense =
    "driverId" in who
      ? inArray(
          document.id,
          db
            .select({ id: documentLink.documentId })
            .from(documentLink)
            .innerJoin(expense, eq(expense.id, documentLink.expenseId))
            .where(eq(expense.driverId, who.driverId)),
        )
      : undefined;
  // The papers of the caller's own scale tickets (SC13).
  const viaTicket = db
    .select({ id: documentLink.documentId })
    .from(documentLink)
    .innerJoin(scaleTicket, eq(scaleTicket.id, documentLink.scaleTicketId))
    .where(ownTickets(db, who));
  // The photos of tips about the places the caller's trips go to.
  const places = db
    .select({ id: sql`coalesce(${tripStop.facilityId}, ${loadStop.facilityId})` })
    .from(trip)
    .innerJoin(tripStop, eq(tripStop.tripId, trip.id))
    .leftJoin(loadStop, eq(loadStop.id, tripStop.loadStopId))
    .where(crew);
  const viaTip = db
    .select({ id: documentLink.documentId })
    .from(documentLink)
    .innerJoin(facilityTip, eq(facilityTip.id, documentLink.facilityTipId))
    .where(and(isNull(facilityTip.hiddenAt), inArray(facilityTip.facilityId, places)));
  // The photos of defects on the truck the caller is in and its trailers, so
  // the next driver sees what the last one did.
  const viaDefect = db
    .select({ id: documentLink.documentId })
    .from(documentLink)
    .innerJoin(maintenanceDefect, eq(maintenanceDefect.id, documentLink.defectId))
    .where(or(truckIs(maintenanceDefect.truckId), inArray(maintenanceDefect.trailerId, trailers)));
  // A device also sees what is linked to its own truck (its registration,
  // permits).
  const viaOwnTruck =
    "truckId" in who
      ? inArray(
          document.id,
          db
            .select({ id: documentLink.documentId })
            .from(documentLink)
            .where(eq(documentLink.truckId, who.truckId)),
        )
      : undefined;
  return or(
    eq(document.uploadedBy, who.principalId),
    inArray(document.id, viaTrip),
    inArray(document.id, viaLoad),
    inArray(document.id, viaAudience),
    inArray(document.id, viaTicket),
    and(eq(document.type, "photo"), inArray(document.id, viaTip)),
    and(eq(document.type, "photo"), inArray(document.id, viaDefect)),
    viaExpense,
    viaOwnTruck,
  ) as SQL;
}

export const DOCUMENT_SORT_NAMES = ["createdAt", "title", "type", "expiresOn"] as const;

export type DocumentQuery = Paging &
  Place & {
    type?: DocumentType | undefined;
    link?: LinkRef | undefined;
    tag?: string | undefined;
    // In the title, the notes, a tag or a page's file name.
    q?: string | undefined;
    // Whether any record names it (src/documents/about.ts), and whether it has
    // an audience.
    linked?: boolean | undefined;
    shared?: boolean | undefined;
    archived?: boolean | undefined;
    // Leave out types (money documents for a caller without rates:read).
    hiddenTypes?: readonly DocumentType[] | undefined;
    // Only the caller's own documents (ownDocuments), or none.
    own?: SQL | "none" | undefined;
    // Documents whose title, notes, tags and file names the caller is not
    // shown: no filter or sort goes by them.
    withheld?: SQL | undefined;
  };

// One page, oldest first unless sorted.
export async function listDocuments(
  db: Pick<Tx, "select">,
  q: DocumentQuery,
): Promise<Listed<DocumentRecord>> {
  if (q.own === "none") return nothingListed(q);
  const shownText = q.withheld ? sql`not (${q.withheld})` : undefined;
  const is = (wanted: boolean | undefined, condition: SQL) =>
    wanted === undefined ? undefined : wanted ? condition : sql`not ${condition}`;
  const filters = and(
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
    is(q.linked, isNamed(sql`"document"."id"`)),
    is(q.shared, sql`exists (select 1 from document_audience a where a.document_id = "document"."id")`),
    q.tag ? and(sql`${document.tags} @> array[${q.tag}]::text[]`, shownText) : undefined,
    q.q
      ? and(
          or(
            ilike(document.title, containing(q.q)),
            ilike(document.notes, containing(q.q)),
            // One tag a line, so that no text runs over two.
            sql`array_to_string(${document.tags}, chr(10)) ilike ${containing(q.q)}`,
            sql`exists (select 1 from document_page g where g.document_id = "document"."id"
              and g.filename ilike ${containing(q.q)})`,
          ),
          shownText,
        )
      : undefined,
  );
  const sorts: SortFields<(typeof DOCUMENT_SORT_NAMES)[number]> = {
    createdAt: [byInstant(document.createdAt)],
    title: [
      naturally(
        q.withheld ? sql`case when ${q.withheld} then null else ${document.title} end` : document.title,
      ),
    ],
    type: [naturally(document.type)],
    expiresOn: [byDay(document.expiresOn)],
  };
  const by = sorting(document.id, sorts, q);
  const rows = await db
    .select({ row: document, key: by.key })
    .from(document)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await withChildren(
      db,
      rows.map((r) => r.row),
    ),
    total: await countOf(db, q, document, filters),
    ...sortedBy(q, rows),
  };
}

// Whether one document is among the caller's own (ownDocuments).
export async function isOwnDocument(db: Pick<Tx, "select">, id: string, own: SQL): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(document)
    .where(and(eq(document.id, id), own));
  return rows.length > 0;
}

// Deletes archived documents archived before `before`, except any that backs
// a live invoice, with their pages, links, audiences and access rows, then
// the blob rows no page names any more. Returns what went, and the SHA-256 of
// each blob row deleted, whose bytes the caller removes from the store after
// commit. dryRun counts and deletes nothing.
export async function purgeArchived(
  tx: Tx,
  before: Date,
  dryRun: boolean,
): Promise<{ documents: number; kept: number; blobs: string[] }> {
  const candidates = await tx
    .select({ id: document.id })
    .from(document)
    .where(and(isNotNull(document.archivedAt), lt(document.archivedAt, before)))
    .for("update");
  const ids: string[] = [];
  let kept = 0;
  for (const { id } of candidates) {
    if (await backsInvoice(tx, id)) kept += 1;
    else ids.push(id);
  }
  if (ids.length === 0) return { documents: 0, kept, blobs: [] };
  const shas = (
    await tx
      .select({ sha256: documentPage.sha256 })
      .from(documentPage)
      .where(inArray(documentPage.documentId, ids))
  ).map((r) => r.sha256);
  const stillUsed = new Set(
    (
      await tx
        .select({ sha256: documentPage.sha256 })
        .from(documentPage)
        .where(and(inArray(documentPage.sha256, shas), notInArray(documentPage.documentId, ids)))
    ).map((r) => r.sha256),
  );
  const unused = [...new Set(shas)].filter((s) => !stillUsed.has(s));
  if (dryRun) return { documents: ids.length, kept, blobs: unused };
  await tx.delete(documentAccess).where(inArray(documentAccess.documentId, ids));
  await tx.delete(documentAudience).where(inArray(documentAudience.documentId, ids));
  await tx.delete(documentLink).where(inArray(documentLink.documentId, ids));
  await tx.delete(documentPage).where(inArray(documentPage.documentId, ids));
  await tx.delete(document).where(inArray(document.id, ids));
  if (unused.length) await tx.delete(blob).where(inArray(blob.sha256, unused));
  return { documents: ids.length, kept, blobs: unused };
}
