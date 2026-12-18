import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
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
    // Pushed updates by email (B13, B14, B16), for kind email. Null types:
    // every type but position. Null position_minutes: no position emails.
    updateTypes: text("update_types").array(),
    positionMinutes: integer("position_minutes"),
    // The last tracking_update emailed, and when update email last went.
    updatesThrough: bigint("updates_through", { mode: "number" }),
    lastUpdateEmailAt: timestamp("last_update_email_at", { withTimezone: true }),
    lastPositionAt: timestamp("last_position_at", { withTimezone: true }),
    // The customer webhook this link was made for, to carry in its payloads.
    webhookId: uuid("webhook_id"),
    // Made by someone holding another link of the load, signing up on its
    // page (src/tracking/signup.ts): revoking that link revokes this one.
    sourceLinkId: uuid("source_link_id").references((): AnyPgColumn => trackingLink.id, {
      onDelete: "cascade",
    }),
    // A sign-up's email address is used only once its holder confirms: the
    // SHA-256 of the code mailed to it, until confirmed_at.
    confirmHash: text("confirm_hash"),
    confirmExpiresAt: timestamp("confirm_expires_at", { withTimezone: true }),
    confirmSentAt: timestamp("confirm_sent_at", { withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("tracking_link_token").on(t.tenantId, t.token),
    index("tracking_link_load_idx").on(t.loadId),
    index("tracking_link_source_idx").on(t.sourceLinkId),
    check("tracking_link_kind", sql`${t.kind} in (${listOf(TRACKING_LINK_KINDS)})`),
    check("tracking_link_email", sql`(${t.kind} = 'email') = (${t.email} is not null)`),
    check("tracking_link_token_format", sql`${t.token} ~ '^olltr_[A-Za-z0-9_-]{43}$'`),
    check("tracking_link_revoked_whole", sql`(${t.revokedAt} is null) = (${t.revokedBy} is null)`),
    check(
      "tracking_link_position_minutes",
      sql`${t.positionMinutes} is null or (${t.kind} = 'email' and ${t.positionMinutes} in (120, 240))`,
    ),
    check("tracking_link_confirm_email", sql`${t.confirmHash} is null or ${t.kind} = 'email'`),
  ],
);

// What pushed updates carry (B13).
export const TRACKING_UPDATE_TYPES = [
  "dispatched",
  "arrived",
  "departed",
  "eta_changed",
  "check_call",
  "delivered",
  "cancelled",
  "position",
] as const;
export type TrackingUpdateType = (typeof TRACKING_UPDATE_TYPES)[number];

// Position intervals a recipient may choose, in minutes (B14). Email: 120 or 240.
export const POSITION_MINUTES = [15, 30, 60, 120, 240] as const;

// What the follower last saw of a load (src/tracking/updates.ts), to tell
// what changed; and the follower's own place in the journal is a tenant
// setting. One row per load with tracking on.
export const trackingSnapshot = pgTable("tracking_snapshot", {
  tenantId: tenantId(),
  loadId: uuid("load_id")
    .primaryKey()
    .references(() => load.id, { onDelete: "cascade" }),
  snapshot: jsonb("snapshot").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// One change to one load, as recipients are told it (B12, B13). Never
// changed; deleted with the load, or by tracking.prune after 30 days.
export const trackingUpdate = pgTable(
  "tracking_update",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    loadId: uuid("load_id")
      .notNull()
      .references(() => load.id, { onDelete: "cascade" }),
    type: text("type").$type<TrackingUpdateType>().notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    // What changed, from an allow-list: the stop, the ETA, the status words.
    detail: jsonb("detail").notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("tracking_update_load_idx").on(t.loadId, t.id),
    index("tracking_update_created_idx").on(t.createdAt),
    check("tracking_update_type", sql`${t.type} in (${listOf(TRACKING_UPDATE_TYPES)})`),
  ],
);

// pending: signed up on a page, waiting for its receiver to pass the check.
export const TRACKING_WEBHOOK_STATUSES = ["pending", "active", "disabled"] as const;
export type TrackingWebhookStatus = (typeof TRACKING_WEBHOOK_STATUSES)[number];

// A customer's own system, told of every update to its loads whose tracking
// is on (B15); or, signed up on a link's page, one load's (load_id). Not an
// R25 webhook: no principal owns it.
export const trackingWebhook = pgTable(
  "tracking_webhook",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    customerId: uuid("customer_id").references(() => customer.id),
    loadId: uuid("load_id").references(() => load.id, { onDelete: "cascade" }),
    // The link whose page it was signed up on: revoking that link deletes it.
    sourceLinkId: uuid("source_link_id").references(() => trackingLink.id, { onDelete: "cascade" }),
    // When its receiver answered the sign-up check (page sign-ups only).
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    url: text("url").notNull(),
    description: text("description"),
    // Null: every type.
    types: text("types").array(),
    // Null: no position updates.
    positionMinutes: integer("position_minutes"),
    // whsec_ secrets; the previous one still signs until previous_expires_at.
    secret: text("secret").notNull(),
    previousSecret: text("previous_secret"),
    previousExpiresAt: timestamp("previous_expires_at", { withTimezone: true }),
    status: text("status").$type<TrackingWebhookStatus>().notNull().default("active"),
    disabledReason: text("disabled_reason"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    failedInRow: integer("failed_in_row").notNull().default(0),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("tracking_webhook_customer_idx").on(t.customerId),
    index("tracking_webhook_load_idx").on(t.loadId),
    check("tracking_webhook_owner", sql`(${t.customerId} is null) <> (${t.loadId} is null)`),
    check("tracking_webhook_status", sql`${t.status} in (${listOf(TRACKING_WEBHOOK_STATUSES)})`),
    check(
      "tracking_webhook_position_minutes",
      sql`${t.positionMinutes} is null or ${t.positionMinutes} in (${sql.raw(POSITION_MINUTES.join(", "))})`,
    ),
  ],
);

// One update (or position) sent to one tracking webhook: the delivery log.
export const trackingWebhookDelivery = pgTable(
  "tracking_webhook_delivery",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => trackingWebhook.id, { onDelete: "cascade" }),
    loadId: uuid("load_id").notNull(),
    type: text("type").$type<TrackingUpdateType>().notNull(),
    // Once per webhook: the update's id, or position:<load>:<minute>.
    key: text("key").notNull(),
    // The body, fixed when queued.
    body: jsonb("body").notNull(),
    status: text("status").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastStatusCode: integer("last_status_code"),
    lastLatencyMs: integer("last_latency_ms"),
    lastError: text("last_error"),
    responseSnippet: text("response_snippet"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("tracking_webhook_delivery_once").on(t.tenantId, t.webhookId, t.key),
    index("tracking_webhook_delivery_list_idx").on(t.webhookId, t.createdAt),
    index("tracking_webhook_delivery_position_idx").on(t.webhookId, t.loadId, t.type, t.createdAt),
    index("tracking_webhook_delivery_created_idx").on(t.createdAt),
    check(
      "tracking_webhook_delivery_status",
      sql`${t.status} in ('pending', 'succeeded', 'failed', 'skipped')`,
    ),
  ],
);
