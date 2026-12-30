import { and, asc, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import type { SignedIn } from "../core/auth/principal.js";
import { type CarrierDetails, carrierDetailsOf } from "../customers/carrier.js";
import type { Tx } from "../db/client.js";
import {
  blob,
  carrierLease,
  complianceRecord,
  customer,
  document,
  documentLink,
  documentPage,
  driver,
  trailer,
  trip,
  truck,
} from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { getBrand } from "../email/brand.js";
import { AttachmentsUnbuildable, jpegOrientation, placeImage } from "../invoices/delivery.js";
import { carrierOf } from "../leases/on.js";
import type { OwnEquipment } from "../maintenance/defects.js";
import { PdfWriter } from "../pdf/document.js";
import { REQUIRED_IN, typeDef } from "./catalog.js";
import { type Clock, type ComplianceRecordView, permitBookRecords } from "./store.js";

// The permit book (decision PI13): what a crew carries in the cab for the
// truck they are in, its trailers, themselves, the company and the carrier it
// is leased to, read at
// /v1/me/permit-book and printed as one PDF. Reach follows the roster now,
// never stored: a driver sees the book of the truck they are seated in, a
// truck's device its truck's. Insurance shows no money.

// Papers a roadside inspection asks for, looked for in every book once the
// fleet keeps compliance records here: the truck's cab card, the IFTA
// licence and proof of auto liability.
const EXPECTED: Array<{
  kind: "permit" | "filing" | "insurance";
  type: string;
  holder: "company" | "truck";
}> = [
  { kind: "filing", type: "irp_cab_card", holder: "truck" },
  { kind: "filing", type: "ifta_license", holder: "company" },
  { kind: "insurance", type: "auto_liability", holder: "company" },
];

// The documents a book prints: a permit's or filing's scan, and of an
// insurance policy only its certificate (a policy's own pages show limits
// and premium, which a crew does not see).
const PAPER_DOCUMENT_TYPES = [
  "permit",
  "registration",
  "ifta",
  "license",
  "medical_card",
  "inspection",
] as const;
const INSURANCE_DOCUMENT_TYPES = ["certificate_of_insurance"] as const;
// A driver's own licence and medical card are theirs: a shared truck device
// does not print them.
const PERSONAL_DOCUMENT_TYPES: readonly string[] = ["license", "medical_card"];

// Of a lease: the statement carried in the truck in place of the agreement
// (49 CFR 376.11(c)(2)), and the agreement itself, which shows what the carrier
// pays, only when the office says so (agreementInCab).
const LEASE_STATEMENT = "lease_statement";
const LEASE_AGREEMENT = "lease_agreement";

// Pages printed into one book at most, in bytes read from the store.
export const BOOK_MAX_BYTES = 20 * 1024 * 1024;

export type BookItem = {
  id: string;
  kind: string;
  type: string;
  label: string;
  number: string | null;
  issuer: string | null;
  jurisdictions: string[];
  holder: ComplianceRecordView["holder"];
  tripId: string | null;
  validFrom: string | null;
  expiresOn: string | null;
  status: string;
  documents: Array<{ id: string; type: string; pages: number }>;
};
export type Missing = {
  kind: string;
  type: string;
  label: string;
  holder: { kind: string; id: string | null; label: string };
};
export type BookPage = {
  documentId: string;
  position: number;
  sha256: string;
  mediaType: (typeof blob.$inferSelect)["mediaType"];
  size: number;
};
// The lease the truck is on, and whose authority it runs under.
export type BookLease = {
  id: string;
  number: string | null;
  startsOn: string;
  endsOn: string | null;
  carrier: CarrierDetails;
  documents: BookItem["documents"];
};
export type PermitBook = {
  lease: BookLease | null;
  truck: { id: string; unitNumber: string } | null;
  trailers: Array<{ id: string; unitNumber: string }>;
  drivers: Array<{ id: string; name: string }>;
  items: BookItem[];
  missing: Missing[];
};

const EMPTY: PermitBook = { lease: null, truck: null, trailers: [], drivers: [], items: [], missing: [] };

async function openTripsOf(db: Pick<Tx, "select">, truckId: string | null) {
  if (!truckId) return [];
  const rows = await db
    .select({ id: trip.id })
    .from(trip)
    .where(and(eq(trip.truckId, truckId), notInArray(trip.status, ["completed", "cancelled"])));
  return rows.map((r) => r.id);
}

// The caller's book, and the pages it would print (read in the same
// transaction). Only a driver or a truck's device has a book: anyone else
// gets an empty one, so me:read alone never reads the company's papers.
export async function permitBookOf(
  db: Pick<Tx, "select">,
  p: SignedIn,
  own: OwnEquipment,
  clock: Clock,
): Promise<{ book: PermitBook; pages: BookPage[] }> {
  if (!bookReach(p)) return { book: EMPTY, pages: [] };
  const device = p.kind === "device";
  const tripIds = await openTripsOf(db, own.truckId);
  const leased = await carrierOf(db, own.truckId, clock.today);
  const carrierId = leased?.carrierId ?? null;
  const records = await permitBookRecords(db, { ...own, tripIds, carrierId }, clock);
  const lease = leased ? await leaseFor(db, leased.leaseId, leased.endsOn) : null;
  const ids = records.map((r) => r.id);
  const docs = ids.length
    ? await db
        .select({
          recordId: documentLink.complianceRecordId,
          id: document.id,
          type: document.type,
          pages: sql<number>`(select count(*)::int from document_page p where p.document_id = ${document.id})`,
          kind: complianceRecord.kind,
          personal: complianceRecord.driverId,
        })
        .from(documentLink)
        .innerJoin(document, eq(document.id, documentLink.documentId))
        .innerJoin(complianceRecord, eq(complianceRecord.id, documentLink.complianceRecordId))
        .where(
          and(
            inArray(documentLink.complianceRecordId, ids),
            isNull(document.archivedAt),
            inArray(document.type, [...PAPER_DOCUMENT_TYPES, ...INSURANCE_DOCUMENT_TYPES]),
          ),
        )
        .orderBy(asc(document.id))
        .then((rows) =>
          rows.filter(
            (d) =>
              (d.kind === "insurance"
                ? (INSURANCE_DOCUMENT_TYPES as readonly string[]).includes(d.type)
                : (PAPER_DOCUMENT_TYPES as readonly string[]).includes(d.type)) &&
              !(device && d.personal && PERSONAL_DOCUMENT_TYPES.includes(d.type)),
          ),
        )
    : [];
  const truckRow = own.truckId
    ? (
        await db
          .select({ id: truck.id, unitNumber: truck.unitNumber })
          .from(truck)
          .where(eq(truck.id, own.truckId))
      )[0]
    : undefined;
  const trailers = own.trailerIds.length
    ? await db
        .select({ id: trailer.id, unitNumber: trailer.unitNumber })
        .from(trailer)
        .where(inArray(trailer.id, own.trailerIds))
    : [];
  const drivers = own.driverIds.length
    ? await db
        .select({ id: driver.id, name: driver.name })
        .from(driver)
        .where(inArray(driver.id, own.driverIds))
    : [];
  const items: BookItem[] = records.map((r) => ({
    id: r.id,
    kind: r.kind,
    type: r.type,
    label: r.label,
    number: r.number,
    issuer: r.issuer,
    jurisdictions: r.jurisdictions,
    holder: r.holder,
    tripId: r.tripId,
    validFrom: r.validFrom,
    expiresOn: r.expiresOn,
    status: r.status,
    documents: docs.filter((d) => d.recordId === r.id).map(({ id, type, pages }) => ({ id, type, pages })),
  }));
  const missing: Missing[] = [];
  const [keeps] = await db
    .select({ id: complianceRecord.id })
    .from(complianceRecord)
    .where(isNull(complianceRecord.archivedAt))
    .limit(1);
  if (keeps) {
    // What the carrier had and let run out: the company's own doesn't stand in.
    const lapsed = carrierId ? await lapsedOfCarrier(db, carrierId, clock.today) : new Set<string>();
    for (const e of EXPECTED) {
      if (e.holder === "truck" && !truckRow) continue;
      const theirsRanOut = lapsed.has(`${e.kind}|${e.type}`);
      // In force today; for insurance, any policy with that coverage line.
      const held = records.some(
        (r) =>
          (!r.validFrom || r.validFrom <= clock.today) &&
          r.kind === e.kind &&
          (r.type === e.type || (r.kind === "insurance" && r.coverages.some((c) => c.type === e.type))) &&
          ((r.holder.kind === "company" && !theirsRanOut) ||
            r.holder.kind === "carrier" ||
            (e.holder === "truck" && r.holder.id === truckRow?.id)),
      );
      if (!held) {
        missing.push({
          kind: e.kind,
          type: e.type,
          label: typeDef(e.kind, e.type)?.label ?? e.type,
          holder:
            e.holder === "truck" && truckRow
              ? { kind: "truck", id: truckRow.id, label: `Truck ${truckRow.unitNumber}` }
              : lease
                ? { kind: "carrier", id: lease.carrier.id, label: lease.carrier.name }
                : { kind: "company", id: null, label: "Company" },
        });
      }
    }
  }
  if (lease && truckRow && !lease.documents.length) {
    missing.push({
      kind: "lease",
      type: LEASE_STATEMENT,
      label: "Lease, or statement of lease",
      holder: { kind: "truck", id: truckRow.id, label: `Truck ${truckRow.unitNumber}` },
    });
  }
  const documentIds = [...new Set([...(lease?.documents ?? []), ...docs].map((d) => d.id))];
  const pages = documentIds.length
    ? await db
        .select({
          documentId: documentPage.documentId,
          position: documentPage.position,
          sha256: documentPage.sha256,
          mediaType: blob.mediaType,
          size: blob.size,
        })
        .from(documentPage)
        .innerJoin(blob, eq(blob.sha256, documentPage.sha256))
        .where(inArray(documentPage.documentId, documentIds))
        .orderBy(asc(documentPage.documentId), asc(documentPage.position))
    : [];
  return { book: { lease, truck: truckRow ?? null, trailers, drivers, items, missing }, pages };
}

// The kinds and types of paper a carrier's records of have all run out.
async function lapsedOfCarrier(db: Pick<Tx, "select">, carrierId: string, today: string) {
  const rows = await db
    .select({ kind: complianceRecord.kind, type: complianceRecord.type })
    .from(complianceRecord)
    .where(
      and(
        eq(complianceRecord.carrierId, carrierId),
        isNull(complianceRecord.archivedAt),
        isNull(complianceRecord.tripId),
      ),
    )
    .groupBy(complianceRecord.kind, complianceRecord.type)
    .having(sql`bool_and(coalesce(${complianceRecord.expiresOn} < ${today}::date, false))`);
  return new Set(rows.map((r) => `${r.kind}|${r.type}`));
}

async function leaseFor(db: Pick<Tx, "select">, id: string, endsOn: string | null): Promise<BookLease> {
  const [row] = await db
    .select({ lease: carrierLease, carrier: customer })
    .from(carrierLease)
    .innerJoin(customer, eq(customer.id, carrierLease.carrierId))
    .where(eq(carrierLease.id, id));
  if (!row) throw new Error("permit book: the lease vanished");
  const documents = await db
    .select({
      id: document.id,
      type: document.type,
      pages: sql<number>`(select count(*)::int from document_page p where p.document_id = ${document.id})`,
    })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(
      and(
        eq(documentLink.leaseId, id),
        isNull(document.archivedAt),
        inArray(
          document.type,
          row.lease.agreementInCab ? [LEASE_STATEMENT, LEASE_AGREEMENT] : [LEASE_STATEMENT],
        ),
      ),
    )
    .orderBy(asc(document.id));
  const { number, startsOn } = row.lease;
  return { id, number, startsOn, endsOn, carrier: carrierDetailsOf(row.carrier), documents };
}

// Weight-distance states the book's permits cover, for the cover page.
const statesOf = (items: BookItem[]) =>
  REQUIRED_IN.filter((r) => items.some((i) => i.type === r.type)).map((r) => r.state);

const PRINTABLE = new Set(["application/pdf", "image/png", "image/jpeg"]);

// The book as one PDF: a cover page listing every paper, then each paper's
// documents (PDF pages and PNG or JPEG images), up to BOOK_MAX_BYTES. A page
// that cannot be printed (another image type, unreadable, over the cap) is
// named on the cover instead. `printed` is exactly the pages printed. A page
// missing from the store throws AttachmentsUnbuildable.
export async function permitBookPdf(
  db: Pick<Tx, "select">,
  blobs: BlobStore,
  book: PermitBook,
  pages: BookPage[],
  now: Date,
): Promise<{ pdf: Uint8Array; printed: Array<{ documentId: string; position: number }> }> {
  const body = await PDFDocument.create();
  const printed: Array<{ documentId: string; position: number }> = [];
  const skipped: string[] = [];
  const labelOfDoc = new Map([
    ...(book.lease?.documents ?? []).map((d) => [d.id, "Lease"] as const),
    ...book.items.flatMap((i) => i.documents.map((d) => [d.id, i.label] as const)),
  ]);
  let bytesUsed = 0;
  for (const p of pages) {
    const name = `${labelOfDoc.get(p.documentId) ?? "A document"}, page ${p.position}`;
    if (!PRINTABLE.has(p.mediaType)) {
      skipped.push(`${name} (${p.mediaType.slice(6).toUpperCase()} image, open it in the app)`);
      continue;
    }
    if (bytesUsed + p.size > BOOK_MAX_BYTES) {
      skipped.push(`${name} (the book is full; open it in the app)`);
      continue;
    }
    const bytes = await blobs.get(p.sha256);
    if (!bytes)
      throw new AttachmentsUnbuildable(`a page is missing from the blob store (${p.sha256.slice(0, 12)})`);
    try {
      if (p.mediaType === "application/pdf") {
        const src = await PDFDocument.load(bytes);
        for (const page of await body.copyPages(src, src.getPageIndices())) body.addPage(page);
      } else {
        const img = p.mediaType === "image/png" ? await body.embedPng(bytes) : await body.embedJpg(bytes);
        placeImage(body.addPage([612, 792]), img, p.mediaType === "image/jpeg" ? jpegOrientation(bytes) : 1);
      }
      bytesUsed += p.size;
      printed.push({ documentId: p.documentId, position: p.position });
    } catch {
      skipped.push(`${name} (could not be read; open it in the app)`);
    }
  }

  const brand = await getBrand(db);
  const w = await PdfWriter.open("Permit book", `${brand.name} permit book`, now);
  w.heading(`Permit book - ${brand.name}`);
  w.paragraph(
    [
      book.truck ? `Truck ${book.truck.unitNumber}` : "No truck",
      ...book.trailers.map((t) => `trailer ${t.unitNumber}`),
      ...book.drivers.map((d) => d.name),
    ].join(", "),
  );
  if (book.lease) w.paragraph(leaseLine(book.lease));
  w.table(
    [
      { label: "Paper", width: 170 },
      { label: "Held by", width: 110 },
      { label: "Number", width: 110 },
      { label: "Good through", width: 80 },
      { label: "Files", width: 46, align: "right" },
    ],
    book.items.map((i) => [
      i.label,
      i.holder.label,
      i.number ?? "",
      i.expiresOn ?? "no end",
      String(i.documents.reduce((n, d) => n + d.pages, 0)),
    ]),
  );
  const states = statesOf(book.items);
  if (states.length)
    w.paragraph(`Weight-distance and highway-use permits on file for: ${states.join(", ")}.`);
  if (book.missing.length) {
    w.paragraph(`Not on file: ${book.missing.map((m) => `${m.label} (${m.holder.label})`).join("; ")}.`);
  }
  if (skipped.length) w.paragraph(`Not printed here: ${skipped.join("; ")}.`);
  const out = await PDFDocument.load(await w.bytes());
  for (const page of await out.copyPages(body, body.getPageIndices())) out.addPage(page);
  return { pdf: await out.save({ useObjectStreams: true }), printed };
}

const leaseLine = ({ carrier: c, number, startsOn, endsOn }: BookLease) =>
  [
    `Leased to ${c.legalName ?? c.name}`,
    ...(c.dotNumber ? [`USDOT ${c.dotNumber}`] : []),
    ...(c.mcNumber ? [`MC ${c.mcNumber}`] : []),
    ...(c.address
      ? [
          [
            c.address.line1,
            c.address.line2,
            c.address.city,
            `${c.address.state} ${c.address.postalCode ?? ""}`.trim(),
          ]
            .filter(Boolean)
            .join(", "),
        ]
      : []),
    ...(c.phone ? [c.phone] : []),
    ...(number ? [`lease ${number}`] : []),
    `from ${startsOn}${endsOn ? ` through ${endsOn}` : ""}`,
  ].join(", ");

// Whether the caller reaches a permit book at all: a driver seated in a
// truck or a truck's device; anyone else gets an empty book.
export const bookReach = (p: SignedIn) => p.kind === "device" || Boolean(p.driverProfileId);
