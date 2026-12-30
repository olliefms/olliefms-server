import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { DRIVER_KIND } from "../../fleet/kinds.js";
import { uuidv7 } from "../../ids.js";
import { trailer, truck } from "./asset.js";
import { complianceRecord } from "./compliance.js";
import { customer } from "./customer.js";
import { driver } from "./driver.js";
import { expense } from "./expense.js";
import { facilityTip } from "./facilityTip.js";
import { carrierLease } from "./lease.js";
import { load, loadStop } from "./load.js";
import { maintenanceDefect, maintenanceRecord } from "./maintenance.js";
import { principal } from "./principal.js";
import { scaleTicket } from "./scaleTicket.js";
import { tenantId } from "./tenant.js";
import { terminal } from "./terminal.js";
import { trip, tripStop } from "./trip.js";

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// What a document is. Load paperwork first, then truck, trailer and driver
// records, then resources for drivers. `other` never satisfies a customer's
// required documents.
export const DOCUMENT_TYPES = [
  "rate_confirmation",
  "bol",
  "pod",
  "lumper_receipt",
  "scale_ticket",
  "fuel_receipt",
  "toll_receipt",
  "parking_receipt",
  // Anything else bought on the road: a repair, parts, supplies (wipers, fluids).
  "receipt",
  "accessorial",
  "invoice_backup",
  "permit",
  "registration",
  "insurance",
  // A certificate of insurance (an ACORD 25), for a customer or a broker (PI19).
  "certificate_of_insurance",
  "inspection",
  "ifta",
  "license",
  "medical_card",
  "manual",
  "policy",
  // Factoring (FC2): a debtor's notice of assignment to a factor, and the
  // factor's letter releasing it.
  "notice_of_assignment",
  "letter_of_release",
  // A lease of the company's trucks to a carrier: the agreement, and the
  // statement carried in the truck in its place (49 CFR 376.11(c)(2)).
  "lease_agreement",
  "lease_statement",
  // A picture: a defect, damage, a seal, a load as loaded.
  "photo",
  "other",
] as const;
export type DocumentType = (typeof DOCUMENT_TYPES)[number];

// What a customer may require before invoicing: every type but other.
export const REQUIRABLE_TYPES = DOCUMENT_TYPES.filter(
  (t) =>
    ![
      "other",
      "photo",
      "notice_of_assignment",
      "letter_of_release",
      "lease_agreement",
      "lease_statement",
    ].includes(t),
) as [DocumentType, ...DocumentType[]];

// Documents that show money: read only with rates:read as well.
export const MONEY_DOCUMENT_TYPES: readonly DocumentType[] = [
  "rate_confirmation",
  "accessorial",
  "invoice_backup",
  // It says what the carrier pays.
  "lease_agreement",
];

// What a driver or truck device may upload to its own trips.
export const DRIVER_UPLOAD_TYPES: readonly DocumentType[] = [
  "bol",
  "pod",
  "lumper_receipt",
  "scale_ticket",
  "fuel_receipt",
  "toll_receipt",
  "parking_receipt",
  "receipt",
  "photo",
  "other",
];

// The file types accepted, by their leading bytes (src/documents/sniff.ts).
export const DOCUMENT_MEDIA_TYPES = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/heic",
  "image/webp",
  "image/tiff",
] as const;
export type DocumentMediaType = (typeof DOCUMENT_MEDIA_TYPES)[number];

// Bytes in the blob store, one row per distinct SHA-256 (its key there). Many
// pages may name the same bytes. src/documents/store.ts writes it.
export const blob = pgTable(
  "blob",
  {
    tenantId: tenantId(),
    sha256: text("sha256").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    mediaType: text("media_type", { enum: DOCUMENT_MEDIA_TYPES }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Per tenant: one tenant's upload never shows that another holds the same
    // bytes, and each tenant's files sit under its own store prefix.
    primaryKey({ columns: [table.tenantId, table.sha256] }),
    check("blob_sha256_hex", sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
    check("blob_size_positive", sql`${table.size} > 0`),
    check("blob_media_type_known", sql`${table.mediaType} in (${listOf(DOCUMENT_MEDIA_TYPES)})`),
  ],
);

// One paper: a 3-page POD is one document with three pages. Archived, never
// deleted, so what an invoice was backed by stays.
export const document = pgTable(
  "document",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    type: text("type", { enum: DOCUMENT_TYPES }).notNull(),
    title: text("title"),
    notes: text("notes"),
    // A permit or registration's last valid day. Null: does not expire.
    expiresOn: date("expires_on", { mode: "string" }),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => principal.id),
    // A truck device's upload: the drivers seated when it was made.
    onBehalfOf: uuid("on_behalf_of").array(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    archivedBy: uuid("archived_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("document_type_idx").on(table.type),
    index("document_uploaded_by_idx").on(table.uploadedBy),
    check("document_type_known", sql`${table.type} in (${listOf(DOCUMENT_TYPES)})`),
    check("document_archived_together", sql`(${table.archivedAt} is null) = (${table.archivedBy} is null)`),
  ],
);

// A document's files, in order. 1 is the first page.
export const documentPage = pgTable(
  "document_page",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    documentId: uuid("document_id")
      .notNull()
      .references(() => document.id),
    position: integer("position").notNull(),
    // With tenant_id, the blob holding the page's bytes.
    sha256: text("sha256").notNull(),
    filename: text("filename"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("document_page_position").on(table.documentId, table.position),
    foreignKey({
      columns: [table.tenantId, table.sha256],
      foreignColumns: [blob.tenantId, blob.sha256],
    }).onDelete("no action"),
    index("document_page_sha256_idx").on(table.sha256),
    check("document_page_position_range", sql`${table.position} >= 1`),
  ],
);

// What a document is about: exactly one record per row, with a real foreign
// key for each kind, so a link never names a record that is gone. One BOL can
// cover two loads; a POD can be linked to a load and the trip stop it came
// from. Deleting a load or trip (allowed only before it is used) takes its
// links with it.
export const documentLink = pgTable(
  "document_link",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    documentId: uuid("document_id")
      .notNull()
      .references(() => document.id),
    loadId: uuid("load_id").references(() => load.id, { onDelete: "cascade" }),
    loadStopId: uuid("load_stop_id").references(() => loadStop.id, { onDelete: "cascade" }),
    tripId: uuid("trip_id").references(() => trip.id, { onDelete: "cascade" }),
    tripStopId: uuid("trip_stop_id").references(() => tripStop.id, { onDelete: "cascade" }),
    driverId: uuid("driver_id").references(() => driver.id, { onDelete: "cascade" }),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "cascade" }),
    trailerId: uuid("trailer_id").references(() => trailer.id, { onDelete: "cascade" }),
    customerId: uuid("customer_id").references(() => customer.id, { onDelete: "cascade" }),
    // A receipt behind an expense. Only an expense never reviewed is deleted,
    // and its links go with it.
    expenseId: uuid("expense_id").references(() => expense.id, { onDelete: "cascade" }),
    // A paper behind a maintenance job: the shop's work order, an inspection
    // report. A record is deleted only with nothing linked to it.
    maintenanceId: uuid("maintenance_id").references(() => maintenanceRecord.id, { onDelete: "cascade" }),
    // A photo of a defect a driver reported (MA6).
    defectId: uuid("defect_id").references(() => maintenanceDefect.id, { onDelete: "cascade" }),
    // A permit, filing or insurance paper (PI1): the scan, a certificate.
    complianceRecordId: uuid("compliance_record_id").references(() => complianceRecord.id, {
      onDelete: "cascade",
    }),
    // A photo of a scale ticket (SC13). It reaches what the ticket's trip does.
    scaleTicketId: uuid("scale_ticket_id").references(() => scaleTicket.id, { onDelete: "cascade" }),
    // A photo with a tip about a facility: seen by every driver sent there.
    facilityTipId: uuid("facility_tip_id").references(() => facilityTip.id, { onDelete: "cascade" }),
    // A lease to a carrier: the agreement, amendments, the statement of lease.
    leaseId: uuid("lease_id").references(() => carrierLease.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("document_link_document_idx").on(table.documentId),
    index("document_link_load_idx").on(table.loadId).where(sql`${table.loadId} is not null`),
    index("document_link_load_stop_idx").on(table.loadStopId).where(sql`${table.loadStopId} is not null`),
    index("document_link_trip_idx").on(table.tripId).where(sql`${table.tripId} is not null`),
    index("document_link_trip_stop_idx").on(table.tripStopId).where(sql`${table.tripStopId} is not null`),
    index("document_link_driver_idx").on(table.driverId).where(sql`${table.driverId} is not null`),
    index("document_link_truck_idx").on(table.truckId).where(sql`${table.truckId} is not null`),
    index("document_link_trailer_idx").on(table.trailerId).where(sql`${table.trailerId} is not null`),
    index("document_link_customer_idx").on(table.customerId).where(sql`${table.customerId} is not null`),
    index("document_link_expense_idx").on(table.expenseId).where(sql`${table.expenseId} is not null`),
    index("document_link_defect_idx").on(table.defectId).where(sql`${table.defectId} is not null`),
    index("document_link_compliance_record_idx")
      .on(table.complianceRecordId)
      .where(sql`${table.complianceRecordId} is not null`),
    index("document_link_scale_ticket_idx")
      .on(table.scaleTicketId)
      .where(sql`${table.scaleTicketId} is not null`),
    index("document_link_facility_tip_idx")
      .on(table.facilityTipId)
      .where(sql`${table.facilityTipId} is not null`),
    index("document_link_maintenance_idx")
      .on(table.maintenanceId)
      .where(sql`${table.maintenanceId} is not null`),
    index("document_link_lease_idx").on(table.leaseId).where(sql`${table.leaseId} is not null`),
    uniqueIndex("document_link_once").on(
      table.documentId,
      sql`coalesce(${table.loadId}, ${table.loadStopId}, ${table.tripId}, ${table.tripStopId}, ${table.driverId}, ${table.truckId}, ${table.trailerId}, ${table.customerId}, ${table.expenseId}, ${table.maintenanceId}, ${table.defectId}, ${table.complianceRecordId}, ${table.scaleTicketId}, ${table.facilityTipId}, ${table.leaseId})`,
    ),
    check(
      "document_link_one_record",
      sql`num_nonnulls(${table.loadId}, ${table.loadStopId}, ${table.tripId}, ${table.tripStopId}, ${table.driverId}, ${table.truckId}, ${table.trailerId}, ${table.customerId}, ${table.expenseId}, ${table.maintenanceId}, ${table.defectId}, ${table.complianceRecordId}, ${table.scaleTicketId}, ${table.facilityTipId}, ${table.leaseId}) = 1`,
    ),
  ],
);

export const LINK_KINDS = [
  "load",
  "loadStop",
  "trip",
  "tripStop",
  DRIVER_KIND,
  "truck",
  "trailer",
  "customer",
  "expense",
  "maintenance",
  "defect",
  "complianceRecord",
  "scaleTicket",
  "facilityTip",
  "lease",
] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

// Driver resources (#5): who among the drivers may read a document, beside
// its links. One row per audience: every driver, one driver, a terminal's
// drivers, whoever is seated in a truck now, or whoever's truck pulls a
// trailer now. Access follows the roster: a driver moved off a truck stops
// seeing that truck's resources at once.
export const documentAudience = pgTable(
  "document_audience",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    documentId: uuid("document_id")
      .notNull()
      .references(() => document.id),
    allDrivers: boolean("all_drivers").notNull().default(false),
    driverId: uuid("driver_id").references(() => driver.id, { onDelete: "cascade" }),
    terminalId: uuid("terminal_id").references(() => terminal.id, { onDelete: "cascade" }),
    truckId: uuid("truck_id").references(() => truck.id, { onDelete: "cascade" }),
    trailerId: uuid("trailer_id").references(() => trailer.id, { onDelete: "cascade" }),
  },
  (table) => [
    index("document_audience_document_idx").on(table.documentId),
    uniqueIndex("document_audience_once").on(
      table.documentId,
      sql`coalesce(${table.driverId}, ${table.terminalId}, ${table.truckId}, ${table.trailerId})`,
    ),
    uniqueIndex("document_audience_all_once").on(table.documentId).where(sql`${table.allDrivers}`),
    check(
      "document_audience_one",
      sql`num_nonnulls(${table.driverId}, ${table.terminalId}, ${table.truckId}, ${table.trailerId}) + (case when ${table.allDrivers} then 1 else 0 end) = 1`,
    ),
  ],
);

export const AUDIENCE_KINDS = ["allDrivers", DRIVER_KIND, "terminal", "truck", "trailer"] as const;
export type AudienceKind = (typeof AUDIENCE_KINDS)[number];

// Who opened which page, and when: every download, with the caller's bearer
// or through a signed link (the principal that asked for the link). Pruned by
// the documents.access-prune job after DOCUMENT_ACCESS_LOG_RETENTION_DAYS.
// Not in the event journal.
// export: in a download of all the company's documents (src/export/files.ts).
// permit_book: printed into a crew's permit book PDF (/v1/me/permit-book/pdf).
export const DOCUMENT_ACCESS_VIA = ["bearer", "link", "permit_book", "export"] as const;
export const documentAccess = pgTable(
  "document_access",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    documentId: uuid("document_id")
      .notNull()
      .references(() => document.id),
    page: integer("page").notNull(),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id),
    via: text("via", { enum: DOCUMENT_ACCESS_VIA }).notNull(),
    accessedAt: timestamp("accessed_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("document_access_document_idx").on(table.documentId, table.accessedAt),
    index("document_access_at_idx").on(table.accessedAt),
    check("document_access_via_known", sql`${table.via} in (${listOf(DOCUMENT_ACCESS_VIA)})`),
  ],
);
