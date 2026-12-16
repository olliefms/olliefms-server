import {
  bigint,
  bigserial,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// One notification for one recipient. The write that causes it raises it in
// its own transaction (src/notifications/raise.ts), which queues a fanout job;
// the job works out the recipients and inserts one row each
// (src/notifications/fanout.ts), and the notifications stream, Web Push and
// webhooks deliver it. id is the stream's cursor, so ids commit in order. type
// is one of the catalog's (src/notifications/catalog.ts); older rows may hold
// other text, so there is no CHECK. A recipient is a principal, never a user.
export const notification = pgTable(
  "notification",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    recipientPrincipalId: uuid("recipient_principal_id")
      .notNull()
      .references(() => principal.id),
    type: text("type").notNull(),
    entityKind: text("entity_kind"),
    entityId: text("entity_id"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    // Null until the recipient marks it read. Unread to read is the only change.
    readAt: timestamp("read_at", { withTimezone: true }),
    // The event that caused it, when one did (a timed notice has none).
    causeEventId: bigint("cause_event_id", { mode: "number" }),
    // What it is about, once per recipient: a fanout that runs twice inserts
    // nothing the second time. Null on rows from before R25.
    dedupeKey: text("dedupe_key"),
  },
  (t) => [
    index("notification_recipient_idx").on(t.recipientPrincipalId, t.id),
    uniqueIndex("notification_dedupe").on(t.recipientPrincipalId, t.dedupeKey),
    index("notification_created_idx").on(t.createdAt),
  ],
);

// Who a principal was the last time they used a notifications route: their
// scopes and, for a device, its truck. Raising reads this, not live tokens, so
// a notification can find people who are not signed in (N1). Refreshed at most
// every few minutes by src/notifications/audience.ts. Principals are never
// deleted; the cascade (here and on settings and subscriptions) is for tests
// that clear them.
export const notificationAudience = pgTable("notification_audience", {
  principalId: uuid("principal_id")
    .primaryKey()
    .references(() => principal.id, { onDelete: "cascade" }),
  scopes: text("scopes").array().notNull(),
  // A truck device's truck. A person's driver profile is looked up when raising.
  truckId: uuid("truck_id"),
  refreshedAt: timestamp("refreshed_at", { withTimezone: true }).notNull().defaultNow(),
});

// A principal's choice for one type: each channel on unless turned off here.
export const notificationSetting = pgTable(
  "notification_setting",
  {
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    inApp: boolean("in_app").notNull().default(true),
    push: boolean("push").notNull().default(true),
    webhook: boolean("webhook").notNull().default(true),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [primaryKey({ columns: [t.principalId, t.type] })],
);

// A browser's (or the driver app's) Web Push subscription for one principal.
export const pushSubscription = pgTable(
  "push_subscription",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("push_subscription_endpoint").on(t.tenantId, t.endpoint),
    index("push_subscription_principal_idx").on(t.principalId, t.createdAt),
  ],
);

export const WEBHOOK_STATUSES = ["active", "disabled"] as const;
export type WebhookStatus = (typeof WEBHOOK_STATUSES)[number];

// A receiver of one principal's own notifications (issue #4). scopes are those
// of the token that registered it: a delivery needs the notification type's
// scope in them as well as in the owner's audience record.
export const webhook = pgTable(
  "webhook",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    principalId: uuid("principal_id")
      .notNull()
      .references(() => principal.id),
    url: text("url").notNull(),
    description: text("description"),
    // Null: every type the owner gets.
    types: text("types").array(),
    scopes: text("scopes").array().notNull(),
    // whsec_ secrets. The previous one still signs until previous_expires_at.
    secret: text("secret").notNull(),
    previousSecret: text("previous_secret"),
    previousExpiresAt: timestamp("previous_expires_at", { withTimezone: true }),
    status: text("status").$type<WebhookStatus>().notNull().default("active"),
    disabledReason: text("disabled_reason"),
    disabledAt: timestamp("disabled_at", { withTimezone: true }),
    lastSuccessAt: timestamp("last_success_at", { withTimezone: true }),
    // Deliveries given up on in a row since the last success.
    failedInRow: integer("failed_in_row").notNull().default(0),
    createdBy: uuid("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [index("webhook_principal_idx").on(t.principalId)],
);

export const DELIVERY_STATUSES = ["pending", "succeeded", "failed", "skipped"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

// One notification sent to one webhook: the delivery log.
export const webhookDelivery = pgTable(
  "webhook_delivery",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    webhookId: uuid("webhook_id")
      .notNull()
      .references(() => webhook.id),
    // Null for a ping.
    notificationId: bigint("notification_id", { mode: "number" }),
    status: text("status").$type<DeliveryStatus>().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastStatusCode: integer("last_status_code"),
    lastLatencyMs: integer("last_latency_ms"),
    lastError: text("last_error"),
    // The first 1 KB of the last response body.
    responseSnippet: text("response_snippet"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    uniqueIndex("webhook_delivery_once").on(t.webhookId, t.notificationId),
    index("webhook_delivery_list_idx").on(t.webhookId, t.createdAt),
    index("webhook_delivery_created_idx").on(t.createdAt),
  ],
);
