import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { customer } from "./customer.js";
import { load } from "./load.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// Broker tracking (R26, decisions B5 to B11 and B17; docs/STATE_MACHINES.md
// section 37; docs/operations/tracking.md). Written only by
// src/tracking/store.ts.

export const TRACKING_LINK_KINDS = ["email", "link"] as const;
export type TrackingLinkKind = (typeof TRACKING_LINK_KINDS)[number];

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// A customer's tracking defaults, copied onto each new load (B17, B11).
export const customerTracking = pgTable("customer_tracking", {
  tenantId: tenantId(),
  customerId: uuid("customer_id")
    .primaryKey()
    .references(() => customer.id),
  // Whether a new load shares tracking. Off for a customer with no row.
  shareDefault: boolean("share_default").notNull().default(false),
  // Whether a new load shows the exact position rather than a coarse one.
  preciseDefault: boolean("precise_default").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// Who at a customer gets a load's tracking by default: copied onto each new
// load as one tracking link each (B5). Archived, never deleted.
export const customerTrackingContact = pgTable(
  "customer_tracking_contact",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id),
    kind: text("kind").$type<TrackingLinkKind>().notNull(),
    label: text("label").notNull(),
    // Lowercase; set exactly for kind email.
    email: text("email"),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (t) => [
    index("customer_tracking_contact_customer_idx").on(t.customerId),
    check("customer_tracking_contact_kind", sql`${t.kind} in (${listOf(TRACKING_LINK_KINDS)})`),
    check("customer_tracking_contact_email", sql`(${t.kind} = 'email') = (${t.email} is not null)`),
  ],
);

// A load's tracking switches (B17, B11). No row: off, coarse.
export const loadTracking = pgTable("load_tracking", {
  tenantId: tenantId(),
  loadId: uuid("load_id")
    .primaryKey()
    .references(() => load.id, { onDelete: "cascade" }),
  enabled: boolean("enabled").notNull().default(false),
  precise: boolean("precise").notNull().default(false),
  updatedBy: uuid("updated_by").references(() => principal.id),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date()),
});

// One recipient of one load's tracking, with its own link (B5, B6): revoked
// alone, counted alone. Whether it works now is derived (B8), never stored.
export const trackingLink = pgTable(
  "tracking_link",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // Deleting a load (only an open one never invoiced) deletes its links.
    loadId: uuid("load_id")
      .notNull()
      .references(() => load.id, { onDelete: "cascade" }),
    kind: text("kind").$type<TrackingLinkKind>().notNull(),
    label: text("label").notNull(),
    email: text("email"),
    // olltr_<43 base64url characters>: 256 random bits. Kept as is, so the
    // office can copy the URL at any time (B6 as Jim changed it).
    token: text("token").notNull(),
    // The customer contact it was copied from, if any.
    contactId: uuid("contact_id").references(() => customerTrackingContact.id),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by").references(() => principal.id),
    // The link's holder asked for no more email (one-click unsubscribe, B4).
    unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true }),
    openCount: integer("open_count").notNull().default(0),
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("tracking_link_token").on(t.tenantId, t.token),
    index("tracking_link_load_idx").on(t.loadId),
    check("tracking_link_kind", sql`${t.kind} in (${listOf(TRACKING_LINK_KINDS)})`),
    check("tracking_link_email", sql`(${t.kind} = 'email') = (${t.email} is not null)`),
    check("tracking_link_token_format", sql`${t.token} ~ '^olltr_[A-Za-z0-9_-]{43}$'`),
    check("tracking_link_revoked_whole", sql`(${t.revokedAt} is null) = (${t.revokedBy} is null)`),
  ],
);
