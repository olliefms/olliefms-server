import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { customer } from "./customer.js";
import { document } from "./document.js";
import { invoice } from "./load.js";
import { principal } from "./principal.js";
import { TENANT_COLUMN, tenantId } from "./tenant.js";

// Factoring (decisions FC1 to FC8, docs/operations/factoring.md,
// docs/STATE_MACHINES.md section 43). Written only by src/factoring/store.ts.

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });
const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));
const money = (name: string) => numeric(name, { precision: 12, scale: 2 });
const percent = (name: string) => numeric(name, { precision: 5, scale: 2 });

// Who invoices the debtor: the factor (its own notice and statement), or the
// carrier, printing the factor's remit-to.
export const FACTOR_SENDS = ["factor_sends", "carrier_sends"] as const;
export type FactorSends = (typeof FACTOR_SENDS)[number];

// A factoring company and the terms the carrier expects from it (FC1). The
// terms only prefill a funding; what the factor reports is what is entered.
export const factor = pgTable(
  "factor",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    name: text("name").notNull(),
    // Where debtors pay: printed on a factored invoice.
    remitName: text("remit_name"),
    remitLine1: text("remit_line1").notNull(),
    remitLine2: text("remit_line2"),
    remitCity: text("remit_city").notNull(),
    remitState: text("remit_state").notNull(),
    remitPostalCode: text("remit_postal_code"),
    remitCountry: text("remit_country").notNull(),
    // Where schedules are emailed.
    email: text("email"),
    phone: text("phone"),
    portalUrl: text("portal_url"),
    // The module that connects this factor's own system (a factoring backend,
    // module interface 0.3.0), by name; null: email or portal by hand.
    module: text("module"),
    sends: text("sends", { enum: FACTOR_SENDS }).notNull().default("carrier_sends"),
    // Of the invoice's balance, in percent.
    advanceRate: percent("advance_rate").notNull(),
    feePercent: percent("fee_percent").notNull(),
    reservePercent: percent("reserve_percent").notNull(),
    // Recourse: the factor may charge an unpaid invoice back this many days
    // after funding. Null: non-recourse.
    recourseDays: integer("recourse_days"),
    isDefault: boolean("is_default").notNull().default(false),
    notes: text("notes"),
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
  (t) => [
    uniqueIndex("factor_name_active")
      .on(TENANT_COLUMN, sql`lower(${t.name})`)
      .where(sql`${t.archivedAt} is null`),
    uniqueIndex("factor_one_default").on(TENANT_COLUMN).where(sql`${t.isDefault}`),
    check("factor_sends_known", sql`${t.sends} in (${listOf(FACTOR_SENDS)})`),
    check(
      "factor_terms_range",
      sql`${t.advanceRate} between 0 and 100 and ${t.feePercent} between 0 and 100 and ${t.reservePercent} between 0 and 100`,
    ),
    check("factor_recourse_range", sql`${t.recourseDays} is null or ${t.recourseDays} between 1 and 365`),
    check("factor_default_active", sql`not ${t.isDefault} or ${t.archivedAt} is null`),
  ],
);

// How a customer's invoices are financed (FC2): factored (by the named factor,
// or the default one), no_buy (the factor declined this debtor) or direct.
// No row: direct.
export const CUSTOMER_FACTORING_MODES = ["factored", "no_buy", "direct"] as const;
export type CustomerFactoringMode = (typeof CUSTOMER_FACTORING_MODES)[number];

export const customerFactoring = pgTable(
  "customer_factoring",
  {
    tenantId: tenantId(),
    customerId: uuid("customer_id")
      .primaryKey()
      .references(() => customer.id),
    mode: text("mode", { enum: CUSTOMER_FACTORING_MODES }).notNull(),
    factorId: uuid("factor_id").references(() => factor.id),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check("customer_factoring_mode_known", sql`${t.mode} in (${listOf(CUSTOMER_FACTORING_MODES)})`),
    check("customer_factoring_factor_when_factored", sql`${t.mode} = 'factored' or ${t.factorId} is null`),
  ],
);

// A notice of assignment sent to a debtor for one factor (FC2): when it was
// sent and acknowledged, the signed notice, and the letter of release when
// the assignment ends.
export const factorNotice = pgTable(
  "factor_notice",
  {
    tenantId: tenantId(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    factorId: uuid("factor_id")
      .notNull()
      .references(() => factor.id),
    sentOn: date("sent_on"),
    acknowledgedOn: date("acknowledged_on"),
    documentId: uuid("document_id").references(() => document.id),
    releasedOn: date("released_on"),
    releaseDocumentId: uuid("release_document_id").references(() => document.id),
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => principal.id),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    primaryKey({ columns: [t.customerId, t.factorId] }),
    check(
      "factor_notice_order",
      sql`(${t.acknowledgedOn} is null or (${t.sentOn} is not null and ${t.acknowledgedOn} >= ${t.sentOn}))`,
    ),
  ],
);

// A schedule of accounts: invoices offered to one factor at once (FC4).
// Status is derived: draft, submitted, funded.
// submitting: handed to the factor's module (a job), not yet accepted.
export const SCHEDULE_STATUSES = ["draft", "submitting", "submitted", "funded"] as const;
export const SUBMIT_METHODS = ["email", "portal", "module"] as const;
export type ScheduleStatus = (typeof SCHEDULE_STATUSES)[number];

export const factoringSchedule = pgTable(
  "factoring_schedule",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    factorId: uuid("factor_id")
      .notNull()
      .references(() => factor.id),
    // 1, 2, 3 per factor, given at creation, never reused.
    scheduleNumber: integer("schedule_number").notNull(),
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    submittedBy: uuid("submitted_by").references(() => principal.id),
    submitMethod: text("submit_method", { enum: SUBMIT_METHODS }),
    // Through the factor's module: queued by, at, and the last failure.
    submitQueuedAt: timestamp("submit_queued_at", { withTimezone: true }),
    submitQueuedBy: uuid("submit_queued_by").references(() => principal.id),
    submitError: text("submit_error"),
    submitReference: text("submit_reference"),
    // The schedule's PDF as submitted.
    pdf: bytea("pdf"),
    fundedOn: date("funded_on"),
    fundedAt: timestamp("funded_at", { withTimezone: true }),
    fundedBy: uuid("funded_by").references(() => principal.id),
    // What the factor deposited for it.
    deposit: money("deposit"),
    notes: text("notes"),
    status: text("status", { enum: SCHEDULE_STATUSES })
      .notNull()
      .generatedAlwaysAs(
        sql`case when funded_at is not null then 'funded' when submitted_at is not null then 'submitted' when submit_queued_at is not null then 'submitting' else 'draft' end`,
      ),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("factoring_schedule_number").on(TENANT_COLUMN, t.factorId, t.scheduleNumber),
    index("factoring_schedule_factor_idx").on(t.factorId, t.status),
    check(
      "factoring_schedule_submitted_whole",
      sql`(${t.submittedAt} is null) = (${t.submittedBy} is null) and (${t.submittedAt} is null) = (${t.submitMethod} is null)`,
    ),
    check(
      "factoring_schedule_queued_whole",
      sql`(${t.submitQueuedAt} is null) = (${t.submitQueuedBy} is null)`,
    ),
    check(
      "factoring_schedule_funded_whole",
      sql`(${t.fundedAt} is null) = (${t.fundedOn} is null) and (${t.fundedAt} is null) = (${t.fundedBy} is null)
        and (${t.fundedAt} is null) = (${t.deposit} is null) and (${t.fundedAt} is null or ${t.submittedAt} is not null)`,
    ),
  ],
);

// An invoice on a schedule, with what it was offered for. A rejected one
// stays, marked, and the invoice may go on another schedule.
export const factoringScheduleInvoice = pgTable(
  "factoring_schedule_invoice",
  {
    tenantId: tenantId(),
    scheduleId: uuid("schedule_id")
      .notNull()
      .references(() => factoringSchedule.id),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoice.id),
    amount: money("amount").notNull(),
    rejectedAt: timestamp("rejected_at", { withTimezone: true }),
    rejectedBy: uuid("rejected_by").references(() => principal.id),
    rejectReason: text("reject_reason"),
  },
  (t) => [
    // Finds what names a row that is deleted (src/tenancy/deletion.ts).
    index("factoring_schedule_invoice_invoice_idx").on(t.invoiceId),
    primaryKey({ columns: [t.scheduleId, t.invoiceId] }),
    uniqueIndex("factoring_schedule_invoice_live")
      .on(TENANT_COLUMN, t.invoiceId)
      .where(sql`${t.rejectedAt} is null`),
    check(
      "factoring_schedule_invoice_reject_whole",
      sql`(${t.rejectedAt} is null) = (${t.rejectedBy} is null) and (${t.rejectedAt} is null) = (${t.rejectReason} is null)`,
    ),
    check("factoring_schedule_invoice_amount_positive", sql`${t.amount} > 0`),
  ],
);

// Every money movement with a factor (FC5), never edited: a mistake is
// reversed by an entry naming it. Amounts are positive; the kind says which
// way it moves.
export const FACTOR_ENTRY_KINDS = [
  "advance",
  "fee",
  "reserve_held",
  "reserve_release",
  "chargeback",
  "chargeback_fee",
  "repurchase",
  "other_fee",
] as const;
export type FactorEntryKind = (typeof FACTOR_ENTRY_KINDS)[number];

export const factorEntry = pgTable(
  "factor_entry",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    factorId: uuid("factor_id")
      .notNull()
      .references(() => factor.id),
    kind: text("kind", { enum: FACTOR_ENTRY_KINDS }).notNull(),
    amount: money("amount").notNull(),
    entryOn: date("entry_on").notNull(),
    invoiceId: uuid("invoice_id").references(() => invoice.id),
    scheduleId: uuid("schedule_id").references(() => factoringSchedule.id),
    // The entry this one reverses (same kind and amount).
    reversesId: uuid("reverses_id"),
    // The factor's own id for a movement its module reported; null when
    // entered by hand. Recorded once per factor.
    externalRef: text("external_ref"),
    note: text("note"),
    // Null: reported by the factor's module.
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("factor_entry_factor_idx").on(t.factorId, t.entryOn),
    index("factor_entry_invoice_idx").on(t.invoiceId),
    uniqueIndex("factor_entry_reversed_once").on(TENANT_COLUMN, t.reversesId),
    uniqueIndex("factor_entry_external_ref").on(TENANT_COLUMN, t.factorId, t.externalRef),
    check("factor_entry_kind_known", sql`${t.kind} in (${listOf(FACTOR_ENTRY_KINDS)})`),
    check("factor_entry_amount_positive", sql`${t.amount} > 0`),
  ],
);
