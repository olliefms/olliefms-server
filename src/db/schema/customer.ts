import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN } from "./tenant.js";

export const INVOICE_DELIVERY_METHODS = ["email", "portal", "mail", "none", "factoring", "edi"] as const;
export type InvoiceDeliveryMethod = (typeof INVOICE_DELIVERY_METHODS)[number];
// Not offered yet: the factoring item and the EDI module switch these on.
export const RESERVED_DELIVERY_METHODS: readonly InvoiceDeliveryMethod[] = ["factoring", "edi"];

// A bill-to party: the shipper, broker or agent a load is invoiced to. Loads
// name one. Never deleted: a customer no longer billed is archived, and an
// archived customer gets no new loads. src/customers/store.ts is the code that
// writes it.
// The longest an appointment can be let slip, in minutes: a week.
export const MAX_ARRIVAL_GRACE = 7 * 24 * 60;

export const customer = pgTable(
  "customer",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    // Where invoices go, in parts like a facility's address, or none at all.
    // state is a state or province code; country is ISO 3166-1 alpha-2.
    billingLine1: text("billing_line1"),
    billingLine2: text("billing_line2"),
    billingCity: text("billing_city"),
    billingState: text("billing_state"),
    billingPostalCode: text("billing_postal_code"),
    billingCountry: text("billing_country"),
    // Where invoices are emailed (lowercase, distinct, in the order given),
    // and who to call about them.
    invoiceEmails: text("invoice_emails").array().notNull().default(sql`'{}'::text[]`),
    phone: text("phone"),
    // Net days: an invoice is due this many days after its date. Null: due on
    // the invoice date (due on receipt).
    paymentTermsDays: integer("payment_terms_days"),
    // How much this customer may owe at once, in the fleet's currency. Shown
    // against what it owes now; never enforced (null: no limit set).
    creditLimit: numeric("credit_limit", { precision: 12, scale: 2 }),
    // The customer's FMCSA docket (MC) and USDOT numbers, digits only.
    mcNumber: text("mc_number"),
    dotNumber: text("dot_number"),
    // For a carrier the company is leased to (src/leases): the name on its
    // authority when that isn't the customer's, its SCAC, where it is based and
    // whom to call on the road. All null: none given.
    carrierLegalName: text("carrier_legal_name"),
    carrierScac: text("carrier_scac"),
    carrierLine1: text("carrier_line1"),
    carrierLine2: text("carrier_line2"),
    carrierCity: text("carrier_city"),
    carrierState: text("carrier_state"),
    carrierPostalCode: text("carrier_postal_code"),
    carrierCountry: text("carrier_country"),
    carrierPhone: text("carrier_phone"),
    carrierEmail: text("carrier_email"),
    notes: text("notes"),
    // Minutes past the appointment its trucks may come and not be late
    // (src/trips/lateness.ts). Null: none. A load or a stop may set its own.
    arrivalGraceMinutes: integer("arrival_grace_minutes"),
    // Document types every invoice for this customer needs on the load first
    // (review D3). podFromBol: a BOL stands in for a missing POD.
    requiredDocuments: text("required_documents").array().notNull().default(sql`'{}'::text[]`),
    podFromBol: boolean("pod_from_bol").notNull().default(false),
    // How invoices reach this customer (decision IV1). Null: email when it
    // has invoice addresses, else portal. factoring and edi are reserved.
    invoiceDeliveryMethod: text("invoice_delivery_method", { enum: INVOICE_DELIVERY_METHODS }),
    // Send on issue (IV4); off: someone presses send.
    invoiceAutoSend: boolean("invoice_auto_send").notNull().default(false),
    // One combined PDF, or the invoice and each document apart (IV3).
    invoiceAttachments: text("invoice_attachments", { enum: ["combined", "separate"] })
      .notNull()
      .default("combined"),
    // Where the office uploads invoices for a portal customer, and how.
    invoicePortalUrl: text("invoice_portal_url"),
    invoicePortalNotes: text("invoice_portal_notes"),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("customer_name_active")
      .on(TENANT_COLUMN, sql`lower(${table.name})`)
      .where(sql`${table.archivedAt} is null`),
    check(
      "customer_invoice_delivery_known",
      sql`${table.invoiceDeliveryMethod} is null or ${table.invoiceDeliveryMethod} in (${sql.raw(INVOICE_DELIVERY_METHODS.map((v) => `'${v}'`).join(", "))})`,
    ),
    index("customer_name_trgm_idx").using("gin", table.name.op("gin_trgm_ops")),
    check(
      "customer_billing_address_whole",
      sql`(${table.billingLine1} is null) = (${table.billingCity} is null)
        and (${table.billingLine1} is null) = (${table.billingState} is null)
        and (${table.billingLine1} is null) = (${table.billingCountry} is null)
        and (${table.billingLine1} is not null or (${table.billingLine2} is null and ${table.billingPostalCode} is null))`,
    ),
    check(
      "customer_carrier_address_whole",
      sql`(${table.carrierLine1} is null) = (${table.carrierCity} is null)
        and (${table.carrierLine1} is null) = (${table.carrierState} is null)
        and (${table.carrierLine1} is null) = (${table.carrierCountry} is null)
        and (${table.carrierLine1} is not null or (${table.carrierLine2} is null and ${table.carrierPostalCode} is null))`,
    ),
    check("customer_carrier_scac", sql`${table.carrierScac} ~ '^[A-Z]{2,4}$'`),
    check("customer_billing_country_code", sql`${table.billingCountry} ~ '^[A-Z]{2}$'`),
    check("customer_payment_terms_range", sql`${table.paymentTermsDays} between 0 and 365`),
    check(
      "customer_arrival_grace_range",
      sql`${table.arrivalGraceMinutes} between 0 and ${sql.raw(String(MAX_ARRIVAL_GRACE))}`,
    ),
    check("customer_credit_limit_range", sql`${table.creditLimit} >= 0`),
    check("customer_mc_number_digits", sql`${table.mcNumber} ~ '^[0-9]{1,8}$'`),
    check("customer_dot_number_digits", sql`${table.dotNumber} ~ '^[0-9]{1,8}$'`),
  ],
);
