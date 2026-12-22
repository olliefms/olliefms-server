import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, max } from "drizzle-orm";
import { degrees, PDFDocument, type PDFImage, type PDFPage } from "pdf-lib";
import type { SignedIn } from "../core/auth/principal.js";
import type { CustomerRow } from "../customers/store.js";
import type { Db, Tx } from "../db/client.js";
import {
  blob,
  customer,
  type DocumentType,
  document,
  documentPage,
  emailMessage,
  facility,
  factor,
  type InvoiceDeliveryMethod,
  invoiceDelivery,
  invoiceRendition,
  load,
  loadStop,
  type PinnedPage,
  RESERVED_DELIVERY_METHODS,
} from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { documentsOfLoad, missingDocuments } from "../documents/evidence.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { queueEmail } from "../email/store.js";
import { writeEvent } from "../events/journal.js";
import { Problem } from "../http/problems.js";
import { raiseFromJob, raiseNotification } from "../notifications/raise.js";
import { money, PdfWriter } from "../pdf/document.js";
import { findInvoice, INVOICE_KIND, type InvoiceRecord } from "./store.js";

// Invoice PDFs and their delivery (decisions IV1 to IV6,
// docs/operations/invoice-delivery.md, docs/STATE_MACHINES.md section 28).
// The PDF is rendered when the invoice is issued and again when what it
// prints changes, and every version is kept (invoice_rendition). A delivery
// is one sending: by email, queued here and sent by the email.send job, which
// builds the files when it sends (deliveryAttachments) and reports back
// (noteEmailOutcome); or recorded by hand, for a portal upload or a mailing.

export const DELIVERY_KIND = "invoice_delivery" as const;
// Email attachments, all files together (IV3).
export const DELIVERY_MAX_BYTES = 20 * 1024 * 1024;

export type RenditionRow = typeof invoiceRendition.$inferSelect;
export type DeliveryRow = typeof invoiceDelivery.$inferSelect;

const conflict = (slug: string, detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, slug, "Conflict", detail, extra);

// The method a customer's invoices go by (IV1): its own, else email when it
// has invoice addresses, else portal.
export function deliveryMethodOf(c: Pick<CustomerRow, "invoiceDeliveryMethod" | "invoiceEmails">) {
  return c.invoiceDeliveryMethod ?? (c.invoiceEmails.length ? "email" : "portal");
}

const dateLine = (d: Date | null, tz: string) =>
  d ? new Intl.DateTimeFormat("en-US", { timeZone: tz, dateStyle: "medium" }).format(d) : "";

const usDate = (day: string) => {
  const [y, m, d] = day.split("-");
  return `${m}/${d}/${y}`;
};

// The invoice as a PDF, from its own copied-in bill-to and lines.
export async function renderInvoicePdf(db: Pick<Tx, "select">, inv: InvoiceRecord): Promise<Uint8Array> {
  const brand = await getBrand(db);
  const logo = await logoBytes(db);
  const loadIds = inv.loads.map((l) => l.id);
  const stops = loadIds.length
    ? await db
        .select({
          loadId: loadStop.loadId,
          type: loadStop.type,
          name: facility.name,
          city: facility.city,
          state: facility.state,
          at: loadStop.appointmentStart,
          tz: loadStop.timezone,
        })
        .from(loadStop)
        .innerJoin(facility, eq(facility.id, loadStop.facilityId))
        .where(inArray(loadStop.loadId, loadIds))
        .orderBy(asc(loadStop.loadId), asc(loadStop.position))
    : [];
  const several = inv.loads.length > 1;
  const w = await PdfWriter.open(
    `Invoice ${inv.invoiceNumber}`,
    `${brand.name} invoice ${inv.invoiceNumber}`,
    inv.createdAt,
  );
  const facts: Array<[string, string]> = [
    ["Invoice", inv.invoiceNumber],
    ["Date", usDate(inv.invoicedOn)],
    ["Due", usDate(inv.dueOn)],
    ["Terms", inv.paymentTermsDays ? `Net ${inv.paymentTermsDays}` : "Due on receipt"],
  ];
  if (inv.supplements) facts.push(["Supplements", inv.supplements.invoiceNumber]);
  if (several) {
    facts.push(["Loads", String(inv.loads.length)]);
  } else {
    const only = inv.loads[0];
    if (only) facts.push(["Load", only.loadNumber]);
    if (only?.customerRef) facts.push(["Your reference", only.customerRef]);
  }
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    inv.kind === "supplemental" ? "SUPPLEMENTAL INVOICE" : "INVOICE",
    facts,
  );
  const cityLine = [inv.billToCity, [inv.billToState, inv.billToPostalCode].filter(Boolean).join(" ")]
    .filter(Boolean)
    .join(", ");
  const billTo = [
    inv.billToName,
    inv.billToLine1,
    inv.billToLine2,
    cityLine,
    inv.billToCountry && inv.billToCountry !== "US" ? inv.billToCountry : null,
    inv.billToMcNumber ? `MC ${inv.billToMcNumber}` : null,
  ].filter((v): v is string => !!v);
  // A factored invoice is paid to the factor (FC3).
  const [assignee] = inv.factorId ? await db.select().from(factor).where(eq(factor.id, inv.factorId)) : [];
  const remitTo = assignee
    ? [
        assignee.remitName ?? assignee.name,
        assignee.remitLine1,
        assignee.remitLine2,
        [assignee.remitCity, [assignee.remitState, assignee.remitPostalCode].filter(Boolean).join(" ")].join(
          ", ",
        ),
        assignee.remitCountry !== "US" ? assignee.remitCountry : null,
      ].filter((v): v is string => !!v)
    : [brand.name];
  w.blocks(["Bill to", billTo], ["Remit to", remitTo]);
  if (assignee) {
    w.paragraph(
      `NOTICE OF ASSIGNMENT: This account has been assigned to ${assignee.name}. Pay only to ${assignee.remitName ?? assignee.name} at the remit-to address above. Payment to anyone else does not discharge this debt.`,
    );
  }
  const stopRow = (s: (typeof stops)[number]) => [
    s.type === "pickup" ? "Pickup" : s.type === "delivery" ? "Delivery" : s.type,
    s.name,
    `${s.city}, ${s.state}`,
    dateLine(s.at, s.tz),
  ];
  if (several) {
    // One row per load: its number, reference, first pickup and last delivery.
    w.heading("Loads");
    w.table(
      [
        { label: "Load", width: 90 },
        { label: "Your reference", width: 110 },
        { label: "From", width: 158 },
        { label: "To", width: 158 },
      ],
      inv.loads.map((l) => {
        const of = stops.filter((s) => s.loadId === l.id);
        const first = of[0];
        const last = of[of.length - 1];
        return [
          l.loadNumber,
          l.customerRef ?? "",
          first ? `${first.city}, ${first.state} ${dateLine(first.at, first.tz)}` : "",
          last && last !== first ? `${last.city}, ${last.state} ${dateLine(last.at, last.tz)}` : "",
        ];
      }),
    );
  } else if (stops.length) {
    w.heading("Shipment");
    w.table(
      [
        { label: "Stop", width: 70 },
        { label: "Facility", width: 210 },
        { label: "City", width: 140 },
        { label: "Appointment", width: 96 },
      ],
      stops.map(stopRow),
    );
  }
  w.heading("Charges");
  const numberOf = new Map(inv.loads.map((l) => [l.id, l.loadNumber]));
  w.table(
    several
      ? [
          { label: "Load", width: 90 },
          { label: "Charge", width: 120 },
          { label: "Description", width: 206 },
          { label: "Amount", width: 100, align: "right" },
        ]
      : [
          { label: "Charge", width: 150 },
          { label: "Description", width: 266 },
          { label: "Amount", width: 100, align: "right" },
        ],
    inv.lines.map((l) => [
      ...(several ? [numberOf.get(l.loadId) ?? ""] : []),
      l.type.replaceAll("_", " "),
      l.description ?? "",
      money(Number(l.amount)),
    ]),
  );
  w.totals([["Total due", money(Number(inv.total))]]);
  if (inv.notes) {
    w.gap(8);
    w.heading("Notes");
    w.paragraph(inv.notes);
  }
  return w.bytes();
}

// Renders the invoice again as a new version: at issue, and after a change to
// what it prints. Nothing happens for a void invoice.
export async function renderInvoice(
  tx: Tx,
  actor: SignedIn | null,
  invoiceId: string,
): Promise<RenditionRow | undefined> {
  const inv = await findInvoice(tx, invoiceId);
  if (!inv || inv.voidedAt !== null) return undefined;
  const pdf = Buffer.from(await renderInvoicePdf(tx, inv));
  const sha256 = createHash("sha256").update(pdf).digest("hex");
  const last = await findRendition(tx, invoiceId);
  // Nothing it prints changed: the latest version stands.
  if (last && last.sha256 === sha256) return last;
  const [row] = await tx
    .insert(invoiceRendition)
    .values({
      invoiceId,
      version: (last?.version ?? 0) + 1,
      pdf,
      sha256,
      createdBy: actor?.principalId ?? null,
    })
    .returning();
  return row;
}

export async function findRendition(
  db: Pick<Tx, "select">,
  invoiceId: string,
  version?: number,
): Promise<RenditionRow | undefined> {
  const [row] = await db
    .select()
    .from(invoiceRendition)
    .where(
      and(
        eq(invoiceRendition.invoiceId, invoiceId),
        version === undefined ? undefined : eq(invoiceRendition.version, version),
      ),
    )
    .orderBy(desc(invoiceRendition.version))
    .limit(1);
  return row;
}

// ---- what goes with the invoice ----

type Page = { sha256: string; size: number; mediaType: string; filename: string | null };
type Attachment = { documentId: string; type: DocumentType; pages: Page[] };

// The documents an email carries (IV3): for each load in the invoice's order,
// for each of the customer's required types in its order, the load's
// documents of that type (a BOL standing in for that load's POD where the
// customer allows it). Each is named by the load it is for.
async function documentsToSend(db: Pick<Tx, "select">, inv: InvoiceRecord, c: CustomerRow) {
  const out: Array<{ id: string; type: DocumentType; loadNumber: string }> = [];
  for (const l of inv.loads) {
    const all = await documentsOfLoad(db, l.id);
    for (const t of c.requiredDocuments) {
      let of = all.filter((d) => d.type === t);
      if (!of.length && t === "pod" && c.podFromBol) of = all.filter((d) => d.type === "bol");
      for (const d of of) if (!out.some((o) => o.id === d.id)) out.push({ ...d, loadNumber: l.loadNumber });
    }
  }
  return out;
}

async function pagesOf(db: Pick<Tx, "select">, ids: string[]): Promise<Attachment[]> {
  if (!ids.length) return [];
  const rows = await db
    .select({
      documentId: documentPage.documentId,
      type: document.type,
      sha256: documentPage.sha256,
      filename: documentPage.filename,
      size: blob.size,
      mediaType: blob.mediaType,
    })
    .from(documentPage)
    .innerJoin(document, eq(document.id, documentPage.documentId))
    .innerJoin(blob, eq(blob.sha256, documentPage.sha256))
    .where(inArray(documentPage.documentId, ids))
    .orderBy(asc(documentPage.documentId), asc(documentPage.position));
  return ids.map((id) => {
    const pages = rows.filter((r) => r.documentId === id);
    return {
      documentId: id,
      type: (pages[0]?.type ?? "other") as DocumentType,
      pages: pages.map(({ sha256, size, mediaType, filename }) => ({ sha256, size, mediaType, filename })),
    };
  });
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "file";
const EXT: Record<string, string> = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/heic": "heic",
  "image/webp": "webp",
  "image/tiff": "tiff",
};
// Pages a combined PDF can take: PDFs, and PNG and JPEG images.
const MERGEABLE = new Set(["application/pdf", "image/jpeg", "image/png"]);

// The file names a delivery sends.
function fileNames(
  inv: InvoiceRecord,
  docs: Attachment[],
  packaging: "combined" | "separate",
  loadOf: Map<string, string>,
) {
  const base =
    inv.loads.length > 1
      ? `Invoice-${safe(inv.invoiceNumber)}`
      : `Invoice-${safe(inv.invoiceNumber)}-Load-${safe(inv.loadNumber)}`;
  const names = [`${base}.pdf`];
  for (const [i, d] of docs.entries()) {
    for (const [j, p] of d.pages.entries()) {
      if (packaging === "combined" && MERGEABLE.has(p.mediaType)) continue;
      const part = d.pages.length > 1 ? `-${j + 1}` : "";
      const loadNumber = loadOf.get(d.documentId) ?? inv.loadNumber;
      names.push(`${safe(d.type)}-${safe(loadNumber)}-${i + 1}${part}.${EXT[p.mediaType] ?? "bin"}`);
    }
  }
  return names;
}

// ---- sending ----

export type SendInput = {
  // Left out: the customer's method.
  method?: "email" | "portal" | "mail" | undefined;
  // Email: these addresses instead of the invoice's.
  to?: string[] | undefined;
  // Portal or mail: the confirmation or tracking number, and the day.
  reference?: string | null | undefined;
  sentOn?: string | undefined;
  note?: string | null | undefined;
  // Only from a factoring schedule's submission (src/factoring): recorded as
  // method factoring, carried by email (to the factor) or a portal upload.
  // module: handed to the factor's module by the factoring.submit job, which
  // builds the files from the pinned pages as an email would.
  factoringVia?: "email" | "portal" | "module" | undefined;
};

export type SendContext = { emailOn: boolean; messageIdDomain: string; today: string };

// Sends the invoice (IV4): queues its email, or records a portal upload or a
// mailing. Undefined when there is no such invoice.
export async function sendInvoice(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  input: SendInput,
  ctx: SendContext,
): Promise<DeliveryRow | undefined> {
  const inv = await findInvoice(tx, invoiceId);
  if (!inv) return undefined;
  if (inv.voidedAt !== null) throw conflict("invoice-void", "The invoice is void");
  const [c] = await tx.select().from(customer).where(eq(customer.id, inv.customerId));
  if (!c) throw new Error("sendInvoice: the invoice's customer is missing");
  // A factored invoice goes to its factor on a schedule (FC4) unless a
  // method is named to send it anyway.
  if (input.factoringVia === undefined && input.method === undefined && inv.factorId !== null) {
    throw conflict(
      "delivery-by-schedule",
      "The invoice is assigned to a factor and goes to it on a schedule (POST /v1/factoring/schedules); name a method to send it to the customer anyway",
    );
  }
  const method: InvoiceDeliveryMethod = input.factoringVia
    ? "factoring"
    : (input.method ?? deliveryMethodOf(c));
  const transport = input.factoringVia ?? method;
  if (method === "none") {
    throw conflict(
      "delivery-none",
      "This customer's invoices are a record only and are never sent; send with a method to send this one anyway",
    );
  }
  if (!input.factoringVia && RESERVED_DELIVERY_METHODS.includes(method)) {
    throw conflict(
      "delivery-unavailable",
      `Sending by ${method} is not available yet; send by email, portal or mail`,
    );
  }
  // The same gate as issue: the required paper is on the load, or waived,
  // for freight that moved (a TONU or an administrative load has none).
  const moved = await tx
    .select({ id: load.id })
    .from(load)
    .where(
      and(
        inArray(
          load.id,
          inv.loads.map((l) => l.id),
        ),
        eq(load.kind, "freight"),
        isNull(load.cancelledAt),
      ),
    );
  if (inv.documentsWaivedReason === null && moved.length) {
    const missing: string[] = [];
    for (const l of moved) {
      for (const t of await missingDocuments(tx, l.id, c.requiredDocuments, c.podFromBol)) {
        if (!missing.includes(t)) missing.push(t);
      }
    }
    if (missing.length) {
      throw conflict(
        "documents-missing",
        `The customer requires ${missing.join(", ")} on the load before the invoice is sent`,
        { missing },
      );
    }
  }
  // Rendered again first: the PDF also prints the load's stops and reference
  // and the company's brand, which may have changed (same bytes: same version).
  const rendition = await renderInvoice(tx, actor, inv.id);
  if (!rendition) throw new Error("sendInvoice: no rendition");
  const base = { invoiceId: inv.id, renditionId: rendition.id, method, createdBy: actor.principalId };
  let row: DeliveryRow;
  let failedNow = false;
  if (transport === "email" || transport === "module") {
    const to =
      transport === "module"
        ? []
        : [...new Set((input.to ?? inv.billToEmails).map((a) => a.trim().toLowerCase()))];
    if (transport === "email" && !to.length) {
      throw conflict(
        "no-recipients",
        "The invoice has no email addresses: give `to`, or add the customer's invoice addresses",
      );
    }
    if (transport === "email" && !ctx.emailOn) {
      throw conflict("email-off", "This tenant cannot send email: no SMTP server is set");
    }
    const toSend = await documentsToSend(tx, inv, c);
    const docs = await pagesOf(
      tx,
      toSend.map((d) => d.id),
    );
    const size = rendition.pdf.length + docs.flatMap((d) => d.pages).reduce((sum, p) => sum + p.size, 0);
    if (size > DELIVERY_MAX_BYTES) {
      throw conflict(
        "attachments-too-large",
        `The invoice and its documents come to ${(size / 1048576).toFixed(1)} MB; email takes 20 MB at most. Send by portal or mail, or send fewer pages`,
        { bytes: size },
      );
    }
    [row] = (await tx
      .insert(invoiceDelivery)
      .values({
        ...base,
        recipients: to,
        packaging: c.invoiceAttachments,
        documentIds: docs.map((d) => d.documentId),
        pages: docs.flatMap((d) =>
          d.pages.map((pg) => ({
            documentId: d.documentId,
            type: d.type,
            sha256: pg.sha256,
            mediaType: pg.mediaType,
            size: pg.size,
          })),
        ),
        files: fileNames(inv, docs, c.invoiceAttachments, new Map(toSend.map((d) => [d.id, d.loadNumber]))),
        status: "queued",
        note: input.note ?? null,
      })
      .returning()) as [DeliveryRow];
  } else {
    [row] = (await tx
      .insert(invoiceDelivery)
      .values({
        ...base,
        packaging: c.invoiceAttachments,
        files: fileNames(inv, [], c.invoiceAttachments, new Map()),
        status: "recorded",
        reference: input.reference ?? null,
        sentOn: input.sentOn ?? ctx.today,
        note: input.note ?? null,
      })
      .returning()) as [DeliveryRow];
  }
  if (transport === "email") {
    const to = row.recipients;
    const brand = await getBrand(tx);
    const r = renderEmail(brand, {
      preheader: `Invoice ${inv.invoiceNumber}, ${money(Number(inv.total))}, due ${usDate(inv.dueOn)}`,
      heading: `Invoice ${inv.invoiceNumber}`,
      paragraphs: [
        `Please find attached invoice ${inv.invoiceNumber} for ${inv.loads.length > 1 ? `loads ${inv.loads.map((l) => l.loadNumber).join(", ")}` : `load ${inv.loadNumber}`}: ${money(Number(inv.total))}, due ${usDate(inv.dueOn)}.`,
        ...(input.note ? [input.note] : []),
      ],
      footer: [
        input.factoringVia
          ? `Sent by ${brand.name} with a schedule of accounts to its factor.`
          : `Sent by ${brand.name} to the invoice address on file. Reply to this message with any question.`,
      ],
    });
    const suppressed: string[] = [];
    for (const address of to) {
      const queued = await queueEmail(
        tx,
        {
          to: address,
          purpose: "invoice",
          subject: `Invoice ${inv.invoiceNumber} - ${inv.loads.length > 1 ? `${inv.loads.length} loads` : `Load ${inv.loadNumber}`} - ${brand.name}`,
          text: r.text,
          html: r.html,
          attachments: [
            ...(r.usesLogo ? [{ kind: "brand-logo" as const, cid: "logo" }] : []),
            { kind: "invoice-delivery" as const, deliveryId: row.id },
          ],
          related: { kind: DELIVERY_KIND, id: row.id },
          createdBy: actor.principalId,
        },
        ctx.messageIdDomain,
      );
      if (queued.status === "suppressed") suppressed.push(address);
    }
    if (suppressed.length) {
      [row] = (await tx
        .update(invoiceDelivery)
        .set({
          status: "failed",
          failure: `Email to ${suppressed.join(", ")} is suppressed (an earlier message was refused, or they unsubscribed)`,
        })
        .where(eq(invoiceDelivery.id, row.id))
        .returning()) as [DeliveryRow];
      failedNow = true;
    }
  }
  writeEvent(tx, {
    type: `${INVOICE_KIND}.updated`,
    entityKind: INVOICE_KIND,
    entityId: inv.id,
    actor,
    payload: { changed: ["delivery"], delivery: { id: row.id, method, status: row.status } },
  });
  if (failedNow) {
    raiseNotification(tx, {
      type: "invoice.delivery_failed",
      entity: { kind: INVOICE_KIND, id: inv.id },
      data: { invoiceNumber: inv.invoiceNumber, loadNumber: inv.loadNumber, reason: row.failure ?? "" },
      target: { kind: "holders" },
      key: `invoice.delivery_failed:${row.id}`,
    });
  }
  return row;
}

// A sending that could not even be queued (an automatic one on issue, which
// must not stop the invoice being issued): recorded as failed, and the office
// told.
export async function recordFailedSend(
  tx: Tx,
  actor: SignedIn,
  invoiceId: string,
  method: InvoiceDeliveryMethod,
  reason: string,
): Promise<DeliveryRow | undefined> {
  const inv = await findInvoice(tx, invoiceId);
  const rendition = inv ? await findRendition(tx, inv.id) : undefined;
  if (!inv || !rendition) return undefined;
  const [row] = (await tx
    .insert(invoiceDelivery)
    .values({
      invoiceId: inv.id,
      renditionId: rendition.id,
      method,
      recipients: inv.billToEmails,
      packaging: "combined",
      status: "failed",
      failure: reason.slice(0, 300),
      createdBy: actor.principalId,
    })
    .returning()) as [DeliveryRow];
  writeEvent(tx, {
    type: `${INVOICE_KIND}.updated`,
    entityKind: INVOICE_KIND,
    entityId: inv.id,
    actor,
    payload: { changed: ["delivery"], delivery: { id: row.id, method, status: row.status } },
  });
  raiseNotification(tx, {
    type: "invoice.delivery_failed",
    entity: { kind: INVOICE_KIND, id: inv.id },
    data: { invoiceNumber: inv.invoiceNumber, loadNumber: inv.loadNumber, reason },
    target: { kind: "holders" },
    key: `invoice.delivery_failed:${row.id}`,
  });
  return row;
}

// A delivery whose files can't be built, ever: a page gone from the blob
// store or a file that doesn't parse. Anything else (the store not
// answering) is worth another try.
export class AttachmentsUnbuildable extends Error {}

// EXIF orientation of a JPEG (1 when none): phone photos are often stored
// sideways with a tag saying how to turn them, which pdf-lib ignores.
export function jpegOrientation(b: Uint8Array): number {
  if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
  let i = 2;
  while (i + 4 < b.length && b[i] === 0xff) {
    const marker = b[i + 1] as number;
    const len = ((b[i + 2] as number) << 8) | (b[i + 3] as number);
    if (marker === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66) {
      const t = i + 10;
      const little = b[t] === 0x49;
      const u16 = (o: number) =>
        little
          ? (b[o] as number) | ((b[o + 1] as number) << 8)
          : ((b[o] as number) << 8) | (b[o + 1] as number);
      const u32 = (o: number) => (little ? u16(o) | (u16(o + 2) << 16) : (u16(o) << 16) | u16(o + 2));
      const ifd = t + u32(t + 4);
      const count = u16(ifd);
      for (let k = 0; k < count; k++) {
        const e = ifd + 2 + k * 12;
        if (e + 10 > b.length) break;
        if (u16(e) === 0x0112) return u16(e + 8);
      }
      return 1;
    }
    if (marker === 0xda) break;
    i += 2 + len;
  }
  return 1;
}

// The files of a delivery, built when its email is sent from the pages
// pinned when it was queued: one combined PDF (with any image a PDF can't
// take apart beside it), or each file on its own.
export async function deliveryAttachments(
  db: Pick<Db, "select">,
  blobs: BlobStore,
  deliveryId: string,
): Promise<Array<{ filename: string; contentType: string; content: Buffer }>> {
  const [d] = await db.select().from(invoiceDelivery).where(eq(invoiceDelivery.id, deliveryId));
  if (!d) throw new AttachmentsUnbuildable("the invoice delivery is gone");
  const [rendition] = await db.select().from(invoiceRendition).where(eq(invoiceRendition.id, d.renditionId));
  if (!rendition) throw new AttachmentsUnbuildable("the invoice PDF is gone");
  const names = [...d.files];
  const out: Array<{ filename: string; contentType: string; content: Buffer }> = [];
  const bytesOf = async (sha: string) => {
    const b = await blobs.get(sha);
    if (!b)
      throw new AttachmentsUnbuildable(
        `a document page is missing from the blob store (${sha.slice(0, 12)})`,
      );
    return b;
  };
  const parse = async <T>(what: string, f: () => Promise<T>) => {
    try {
      return await f();
    } catch (err) {
      throw new AttachmentsUnbuildable(`a ${what} page could not be read: ${(err as Error).message}`);
    }
  };
  if (d.packaging === "combined") {
    const merged = await PDFDocument.load(rendition.pdf);
    const loose: PinnedPage[] = [];
    for (const p of d.pages) {
      if (p.mediaType === "application/pdf") {
        const bytes = await bytesOf(p.sha256);
        const src = await parse(p.type, () => PDFDocument.load(bytes, { ignoreEncryption: true }));
        for (const page of await parse(p.type, () => merged.copyPages(src, src.getPageIndices())))
          merged.addPage(page);
      } else if (p.mediaType === "image/png" || p.mediaType === "image/jpeg") {
        const bytes = await bytesOf(p.sha256);
        const img = await parse(p.type, () =>
          p.mediaType === "image/png" ? merged.embedPng(bytes) : merged.embedJpg(bytes),
        );
        placeImage(
          merged.addPage([612, 792]),
          img,
          p.mediaType === "image/jpeg" ? jpegOrientation(bytes) : 1,
        );
      } else loose.push(p);
    }
    out.push({
      filename: names.shift() ?? "invoice.pdf",
      contentType: "application/pdf",
      content: Buffer.from(await merged.save({ useObjectStreams: true })),
    });
    for (const p of loose)
      out.push({
        filename: names.shift() ?? "file",
        contentType: p.mediaType,
        content: Buffer.from(await bytesOf(p.sha256)),
      });
  } else {
    out.push({
      filename: names.shift() ?? "invoice.pdf",
      contentType: "application/pdf",
      content: rendition.pdf,
    });
    for (const p of d.pages)
      out.push({
        filename: names.shift() ?? "file",
        contentType: p.mediaType,
        content: Buffer.from(await bytesOf(p.sha256)),
      });
  }
  return out;
}

// An image on a letter page inside a half-inch margin, turned upright by
// its EXIF orientation (3: upside down, 6: turned right, 8: turned left;
// mirrored forms are turned the same way).
export function placeImage(page: PDFPage, img: PDFImage, orientation: number) {
  const turn =
    orientation === 3 || orientation === 4
      ? 180
      : orientation >= 5 && orientation <= 6
        ? 90
        : orientation >= 7
          ? 270
          : 0;
  const sideways = turn === 90 || turn === 270;
  const shownW = sideways ? img.height : img.width;
  const shownH = sideways ? img.width : img.height;
  const s = Math.min(576 / shownW, 756 / shownH, 1);
  const w = img.width * s;
  const h = img.height * s;
  const left = (612 - shownW * s) / 2;
  const bottom = (792 - shownH * s) / 2;
  // pdf-lib turns an image about its lower left corner, counterclockwise.
  if (turn === 90) page.drawImage(img, { x: left, y: bottom + w, width: w, height: h, rotate: degrees(-90) });
  else if (turn === 270)
    page.drawImage(img, { x: left + h, y: bottom, width: w, height: h, rotate: degrees(90) });
  else if (turn === 180)
    page.drawImage(img, { x: left + w, y: bottom + h, width: w, height: h, rotate: degrees(180) });
  else page.drawImage(img, { x: left, y: bottom, width: w, height: h });
}

// The email.send job reports each invoice message's end (IV5): the delivery
// is sent once all its messages are, failed as soon as one fails, which
// raises invoice.delivery_failed once.
export async function noteEmailOutcome(
  db: Db,
  m: { relatedKind: string | null; relatedId: string | null },
  outcome: "sent" | "failed",
  reason?: string,
) {
  if (m.relatedKind !== DELIVERY_KIND || !m.relatedId) return;
  const [d] = await db.select().from(invoiceDelivery).where(eq(invoiceDelivery.id, m.relatedId));
  // Only a sending still queued changes.
  if (d?.status !== "queued") return;
  if (outcome === "failed") {
    await db
      .update(invoiceDelivery)
      .set({ status: "failed", failure: (reason ?? "the message was not sent").slice(0, 300) })
      .where(and(eq(invoiceDelivery.id, d.id), eq(invoiceDelivery.status, d.status)));
    const inv = await findInvoice(db, d.invoiceId);
    await raiseFromJob(db, {
      type: "invoice.delivery_failed",
      entity: { kind: INVOICE_KIND, id: d.invoiceId },
      data: {
        invoiceNumber: inv?.invoiceNumber ?? "",
        loadNumber: inv?.loadNumber ?? "",
        reason: reason ?? "",
      },
      target: { kind: "holders" },
      key: `invoice.delivery_failed:${d.id}`,
    });
    return;
  }
  const messages = await db
    .select({ status: emailMessage.status })
    .from(emailMessage)
    .where(and(eq(emailMessage.relatedKind, DELIVERY_KIND), eq(emailMessage.relatedId, d.id)));
  if (messages.every((x) => x.status === "sent")) {
    await db
      .update(invoiceDelivery)
      .set({ status: "sent" })
      .where(and(eq(invoiceDelivery.id, d.id), eq(invoiceDelivery.status, "queued")));
  }
}

export async function listDeliveries(db: Pick<Tx, "select">, invoiceId: string) {
  const rows = await db
    .select({ row: invoiceDelivery, version: invoiceRendition.version })
    .from(invoiceDelivery)
    .innerJoin(invoiceRendition, eq(invoiceRendition.id, invoiceDelivery.renditionId))
    .where(eq(invoiceDelivery.invoiceId, invoiceId))
    .orderBy(desc(invoiceDelivery.createdAt), desc(invoiceDelivery.id));
  return rows.map((r) => ({ ...r.row, version: r.version }));
}
