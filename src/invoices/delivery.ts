import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, max } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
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
  type InvoiceDeliveryMethod,
  invoiceDelivery,
  invoiceRendition,
  load,
  loadStop,
  RESERVED_DELIVERY_METHODS,
} from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { documentsOfLoad, missingDocuments } from "../documents/store.js";
import { getBrand, logoBytes } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { queueEmail } from "../email/store.js";
import { writeEvent } from "../events/journal.js";
import { Problem } from "../http/problems.js";
import { raiseFromJob } from "../notifications/raise.js";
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
  const stops = await db
    .select({
      type: loadStop.type,
      name: facility.name,
      city: facility.city,
      state: facility.state,
      at: loadStop.appointmentStart,
      tz: loadStop.timezone,
    })
    .from(loadStop)
    .innerJoin(facility, eq(facility.id, loadStop.facilityId))
    .where(eq(loadStop.loadId, inv.loadId))
    .orderBy(asc(loadStop.position));
  const [ref] = await db.select({ customerRef: load.customerRef }).from(load).where(eq(load.id, inv.loadId));
  const w = await PdfWriter.open(
    `Invoice ${inv.invoiceNumber}`,
    `${brand.name} invoice ${inv.invoiceNumber}`,
  );
  const facts: Array<[string, string]> = [
    ["Invoice", inv.invoiceNumber],
    ["Date", usDate(inv.invoicedOn)],
    ["Due", usDate(inv.dueOn)],
    ["Terms", inv.paymentTermsDays ? `Net ${inv.paymentTermsDays}` : "Due on receipt"],
    ["Load", inv.loadNumber],
  ];
  if (ref?.customerRef) facts.push(["Your reference", ref.customerRef]);
  await w.header(
    { name: brand.name, logo: logo ? { bytes: logo.bytes, mediaType: logo.mediaType } : null },
    "INVOICE",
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
  w.blocks(["Bill to", billTo], ["Remit to", [brand.name]]);
  if (stops.length) {
    w.heading("Shipment");
    w.table(
      [
        { label: "Stop", width: 70 },
        { label: "Facility", width: 210 },
        { label: "City", width: 140 },
        { label: "Appointment", width: 96 },
      ],
      stops.map((s) => [
        s.type === "pickup" ? "Pickup" : s.type === "delivery" ? "Delivery" : s.type,
        s.name,
        `${s.city}, ${s.state}`,
        dateLine(s.at, s.tz),
      ]),
    );
  }
  w.heading("Charges");
  w.table(
    [
      { label: "Charge", width: 150 },
      { label: "Description", width: 266 },
      { label: "Amount", width: 100, align: "right" },
    ],
    inv.lines.map((l) => [l.type.replaceAll("_", " "), l.description ?? "", money(Number(l.amount))]),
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

// The documents an email carries (IV3): for each of the customer's required
// types in its order, the load's documents of that type (a BOL standing in
// for the POD where the customer allows it).
async function documentsToSend(db: Pick<Tx, "select">, inv: InvoiceRecord, c: CustomerRow) {
  const all = await documentsOfLoad(db, inv.loadId);
  const out: Array<{ id: string; type: DocumentType }> = [];
  for (const t of c.requiredDocuments) {
    let of = all.filter((d) => d.type === t);
    if (!of.length && t === "pod" && c.podFromBol) of = all.filter((d) => d.type === "bol");
    for (const d of of) if (!out.some((o) => o.id === d.id)) out.push(d);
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
function fileNames(inv: InvoiceRecord, docs: Attachment[], packaging: "combined" | "separate") {
  const base = `Invoice-${safe(inv.invoiceNumber)}-Load-${safe(inv.loadNumber)}`;
  const names = [`${base}.pdf`];
  for (const [i, d] of docs.entries()) {
    for (const [j, p] of d.pages.entries()) {
      if (packaging === "combined" && MERGEABLE.has(p.mediaType)) continue;
      const part = d.pages.length > 1 ? `-${j + 1}` : "";
      names.push(`${safe(d.type)}-${safe(inv.loadNumber)}-${i + 1}${part}.${EXT[p.mediaType] ?? "bin"}`);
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
  const method: InvoiceDeliveryMethod = input.method ?? deliveryMethodOf(c);
  if (method === "none") {
    throw conflict(
      "delivery-none",
      "This customer's invoices are a record only and are never sent; send with a method to send this one anyway",
    );
  }
  if (RESERVED_DELIVERY_METHODS.includes(method)) {
    throw conflict(
      "delivery-unavailable",
      `Sending by ${method} is not available yet; send by email, portal or mail`,
    );
  }
  // The same gate as issue: the required paper is on the load, or waived,
  // for freight that moved (a TONU or an administrative load has none).
  const [l] = await tx
    .select({ kind: load.kind, cancelledAt: load.cancelledAt })
    .from(load)
    .where(eq(load.id, inv.loadId));
  if (inv.documentsWaivedReason === null && l?.kind === "freight" && l.cancelledAt === null) {
    const missing = await missingDocuments(tx, inv.loadId, c.requiredDocuments, c.podFromBol);
    if (missing.length) {
      throw conflict(
        "documents-missing",
        `The customer requires ${missing.join(", ")} on the load before the invoice is sent`,
        { missing },
      );
    }
  }
  const rendition = (await findRendition(tx, inv.id)) ?? (await renderInvoice(tx, actor, inv.id));
  if (!rendition) throw new Error("sendInvoice: no rendition");
  const base = { invoiceId: inv.id, renditionId: rendition.id, method, createdBy: actor.principalId };
  let row: DeliveryRow;
  if (method === "email") {
    const to = [...new Set((input.to ?? inv.billToEmails).map((a) => a.trim().toLowerCase()))];
    if (!to.length) {
      throw conflict(
        "no-recipients",
        "The invoice has no email addresses: give `to`, or add the customer's invoice addresses",
      );
    }
    if (!ctx.emailOn) throw conflict("email-off", "This tenant cannot send email: no SMTP server is set");
    const docs = await pagesOf(
      tx,
      (await documentsToSend(tx, inv, c)).map((d) => d.id),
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
        files: fileNames(inv, docs, c.invoiceAttachments),
        status: "queued",
        note: input.note ?? null,
      })
      .returning()) as [DeliveryRow];
    const brand = await getBrand(tx);
    const r = renderEmail(brand, {
      preheader: `Invoice ${inv.invoiceNumber}, ${money(Number(inv.total))}, due ${usDate(inv.dueOn)}`,
      heading: `Invoice ${inv.invoiceNumber}`,
      paragraphs: [
        `Please find attached invoice ${inv.invoiceNumber} for load ${inv.loadNumber}: ${money(Number(inv.total))}, due ${usDate(inv.dueOn)}.`,
        ...(input.note ? [input.note] : []),
      ],
      footer: [
        `Sent by ${brand.name} to the invoice address on file. Reply to this message with any question.`,
      ],
    });
    const suppressed: string[] = [];
    for (const address of to) {
      const queued = await queueEmail(
        tx,
        {
          to: address,
          purpose: "invoice",
          subject: `Invoice ${inv.invoiceNumber} - Load ${inv.loadNumber} - ${brand.name}`,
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
    }
  } else {
    [row] = (await tx
      .insert(invoiceDelivery)
      .values({
        ...base,
        packaging: c.invoiceAttachments,
        files: [`Invoice-${safe(inv.invoiceNumber)}-Load-${safe(inv.loadNumber)}.pdf`],
        status: "recorded",
        reference: input.reference ?? null,
        sentOn: input.sentOn ?? ctx.today,
        note: input.note ?? null,
      })
      .returning()) as [DeliveryRow];
  }
  writeEvent(tx, {
    type: `${INVOICE_KIND}.updated`,
    entityKind: INVOICE_KIND,
    entityId: inv.id,
    actor,
    payload: { changed: ["delivery"], delivery: { id: row.id, method, status: row.status } },
  });
  return row;
}

// The files of a delivery, built when its email is sent: one combined PDF
// (with any image a PDF can't take apart), or each file on its own.
export async function deliveryAttachments(
  db: Pick<Db, "select">,
  blobs: BlobStore,
  deliveryId: string,
): Promise<Array<{ filename: string; contentType: string; content: Buffer }>> {
  const [d] = await db.select().from(invoiceDelivery).where(eq(invoiceDelivery.id, deliveryId));
  if (!d) throw new Error("the invoice delivery is gone");
  const [rendition] = await db.select().from(invoiceRendition).where(eq(invoiceRendition.id, d.renditionId));
  if (!rendition) throw new Error("the invoice rendition is gone");
  const docs = await pagesOf(db, d.documentIds);
  const names = [...d.files];
  const out: Array<{ filename: string; contentType: string; content: Buffer }> = [];
  const bytesOf = async (sha: string) => {
    const b = await blobs.get(sha);
    if (!b) throw new Error(`a document page is missing from the blob store (${sha.slice(0, 12)})`);
    return b;
  };
  if (d.packaging === "combined") {
    const merged = await PDFDocument.load(rendition.pdf);
    const loose: Page[] = [];
    for (const doc of docs) {
      for (const p of doc.pages) {
        if (p.mediaType === "application/pdf") {
          const src = await PDFDocument.load(await bytesOf(p.sha256), { ignoreEncryption: true });
          for (const page of await merged.copyPages(src, src.getPageIndices())) merged.addPage(page);
        } else if (p.mediaType === "image/png" || p.mediaType === "image/jpeg") {
          const bytes = await bytesOf(p.sha256);
          const img =
            p.mediaType === "image/png" ? await merged.embedPng(bytes) : await merged.embedJpg(bytes);
          // Letter, the image fitted inside a half-inch margin.
          const page = merged.addPage([612, 792]);
          const scale = Math.min(576 / img.width, 756 / img.height, 1);
          page.drawImage(img, {
            x: (612 - img.width * scale) / 2,
            y: (792 - img.height * scale) / 2,
            width: img.width * scale,
            height: img.height * scale,
          });
        } else loose.push(p);
      }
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
    for (const p of docs.flatMap((x) => x.pages))
      out.push({
        filename: names.shift() ?? "file",
        contentType: p.mediaType,
        content: Buffer.from(await bytesOf(p.sha256)),
      });
  }
  return out;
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
  if (!d || d.status === "failed") return;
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
