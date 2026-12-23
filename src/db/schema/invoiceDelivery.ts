import { sql } from "drizzle-orm";
import {
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { INVOICE_DELIVERY_METHODS, type InvoiceDeliveryMethod } from "./customer.js";
import { invoice } from "./load.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// Invoice PDFs and their delivery (decisions IV1 to IV6,
// docs/operations/invoice-delivery.md). Written only by src/invoices/delivery.ts.

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// The invoice as the customer gets it (IV2): rendered when it is issued and
// again when what it prints changes; every version is kept, so what was sent
// can always be shown. Small (tens of KB), so the bytes live in the row.
export const invoiceRendition = pgTable(
  "invoice_rendition",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    version: integer("version").notNull(),
    pdf: bytea("pdf").notNull(),
    sha256: text("sha256").notNull(),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("invoice_rendition_invoice_idx").on(t.invoiceId),
    uniqueIndex("invoice_rendition_version").on(TENANT_COLUMN, t.invoiceId, t.version),
    check("invoice_rendition_version_positive", sql`${t.version} > 0`),
  ],
);

export const INVOICE_DELIVERY_STATUSES = ["queued", "sent", "failed", "recorded"] as const;
export type InvoiceDeliveryStatus = (typeof INVOICE_DELIVERY_STATUSES)[number];

export type PinnedPage = {
  documentId: string;
  type: string;
  sha256: string;
  mediaType: string;
  size: number;
};

// One sending of an invoice (IV5): by email (queued, then sent or failed, from
// its messages), or recorded by hand for a portal upload or a mailing.
export const invoiceDelivery = pgTable(
  "invoice_delivery",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    renditionId: uuid("rendition_id")
      .notNull()
      .references(() => invoiceRendition.id),
    method: text("method").$type<InvoiceDeliveryMethod>().notNull(),
    recipients: text("recipients").array().notNull().default(sql`'{}'::text[]`),
    // combined: one PDF; separate: each file apart.
    packaging: text("packaging", { enum: ["combined", "separate"] }).notNull(),
    // The documents sent with the invoice, in order (IV3), and the file
    // names that went: the invoice first, then each document's.
    documentIds: uuid("document_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // Each page that goes, pinned when the sending is queued: the email is
    // built from these, whatever happens to the documents after.
    pages: jsonb("pages").$type<PinnedPage[]>().notNull().default(sql`'[]'::jsonb`),
    files: text("files").array().notNull().default(sql`'{}'::text[]`),
    status: text("status").$type<InvoiceDeliveryStatus>().notNull(),
    failure: text("failure"),
    // A portal's confirmation number or a mailing's tracking number.
    reference: text("reference"),
    // The day it went, for one recorded by hand.
    sentOn: date("sent_on", { mode: "string" }),
    note: text("note"),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    index("invoice_delivery_invoice_idx").on(t.invoiceId, t.createdAt),
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("invoice_delivery_rendition_idx").on(t.renditionId),
    check("invoice_delivery_method_known", sql`${t.method} in (${listOf(INVOICE_DELIVERY_METHODS)})`),
    check("invoice_delivery_status_known", sql`${t.status} in (${listOf(INVOICE_DELIVERY_STATUSES)})`),
  ],
);
