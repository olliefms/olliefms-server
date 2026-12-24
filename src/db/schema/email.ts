import { sql } from "drizzle-orm";
import {
  check,
  customType,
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
import { principal } from "./principal.js";
import { tenantId } from "./tenant.js";

// Outbound email (src/email/, docs/STATE_MACHINES.md section 36,
// docs/operations/email-and-branding.md). Email is a core service: tracking is
// its first caller; notifications, dispatch messages and invoice delivery use
// the same queue. Written only by src/email/store.ts (queue, suppressions) and
// the email.send job (src/email/send.ts).

export const EMAIL_STATUSES = ["queued", "sent", "failed", "suppressed", "cancelled"] as const;
export type EmailStatus = (typeof EMAIL_STATUSES)[number];

// What a message is for: the caller names it, so the log can be read by
// purpose and a later inbound path can file replies.
export const EMAIL_PURPOSES = [
  "test",
  "tracking.link",
  "tracking.update",
  "tracking.confirm",
  "invoice",
  "statement",
  "factoring",
  "certificate",
  "company.deletion",
] as const;
export type EmailPurpose = (typeof EMAIL_PURPOSES)[number];

export type EmailAttachment =
  // The tenant's logo, inline as cid:logo.
  | { kind: "brand-logo"; cid: string }
  // An invoice delivery's files, built when the message is sent
  // (src/invoices/delivery.ts).
  | { kind: "invoice-delivery"; deliveryId: string }
  // A customer statement's PDF, kept in customer_statement
  // (src/receivables/statement.ts).
  | { kind: "customer-statement"; statementId: string }
  // A factoring schedule's PDF, kept on the schedule (src/factoring).
  | { kind: "factoring-schedule"; scheduleId: string }
  // A document's pages as they were when the message was queued, merged into
  // one PDF (src/email/documentPdf.ts).
  | {
      kind: "document";
      filename: string;
      pages: Array<{ sha256: string; mediaType: string }>;
    };

const listOf = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(", "));

// One message to one address. The body is kept only until the message is sent
// or given up on: it can hold a secret link. Never deleted by the API; pruned
// after EMAIL_LOG_RETENTION_DAYS.
export const emailMessage = pgTable(
  "email_message",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    purpose: text("purpose").$type<EmailPurpose>().notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    bodyText: text("body_text"),
    bodyHtml: text("body_html"),
    attachments: jsonb("attachments").$type<EmailAttachment[]>().notNull().default(sql`'[]'::jsonb`),
    // Extra headers (List-Unsubscribe and its -Post), set by the caller.
    headers: jsonb("headers").$type<Record<string, string>>().notNull().default(sql`'{}'::jsonb`),
    status: text("status").$type<EmailStatus>().notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    // The Message-ID header this server gave the message: <id@host>. A reply
    // names it in In-Reply-To, so replies could be matched later.
    messageIdHeader: text("message_id_header").notNull(),
    // Which transport sent it: the server's default or the tenant's own.
    transport: text("transport", { enum: ["server", "tenant"] }),
    // What the message is about, for the record's own log: kind and id.
    relatedKind: text("related_kind"),
    relatedId: uuid("related_id"),
    createdBy: uuid("created_by").references(() => principal.id),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => [
    index("email_message_created_idx").on(t.createdAt),
    index("email_message_related_idx").on(t.relatedKind, t.relatedId, t.createdAt),
    check("email_message_status_known", sql`${t.status} in (${listOf(EMAIL_STATUSES)})`),
    check("email_message_purpose_known", sql`${t.purpose} in (${listOf(EMAIL_PURPOSES)})`),
    check("email_message_related_whole", sql`(${t.relatedKind} is null) = (${t.relatedId} is null)`),
  ],
);

// Addresses a tenant sends nothing to: one whose server refused it for good
// (an SMTP 5xx answer), or one whose holder asked to stop (`reason`). The
// office can remove one.
export const emailSuppression = pgTable(
  "email_suppression",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // Lowercase.
    address: text("address").notNull(),
    reason: text("reason", { enum: ["rejected", "unsubscribed", "manual"] }).notNull(),
    detail: text("detail"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("email_suppression_address").on(t.tenantId, t.address),
    check("email_suppression_lowercase", sql`${t.address} = lower(${t.address})`),
  ],
);

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

// A tenant's brand (decision B18): its display name and logo for the public
// tracking page and email. One row per tenant at most. Every other color is
// worked out from its two (src/email/palette.ts), never stored. The logo is small (512 KB at
// most) and changes rarely, so its bytes are kept in the row.
export const tenantBrand = pgTable(
  "tenant_brand",
  {
    tenantId: tenantId().primaryKey(),
    // Null: the tenant's name.
    displayName: text("display_name"),
    // Where replies to the tenant's email go. Null: no Reply-To.
    replyTo: text("reply_to"),
    // Main color, #rrggbb in lowercase. Null: each app's own.
    mainColor: text("main_color"),
    // The menu's color beside it, the same way. Null: a deep shade of the main one.
    menuColor: text("menu_color"),
    logo: bytea("logo"),
    logoMediaType: text("logo_media_type", { enum: ["image/png", "image/jpeg", "image/webp"] }),
    logoSha256: text("logo_sha256"),
    logoWidth: integer("logo_width"),
    logoHeight: integer("logo_height"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check(
      "tenant_brand_logo_whole",
      sql`(${t.logo} is null) = (${t.logoMediaType} is null)
        and (${t.logo} is null) = (${t.logoSha256} is null)
        and (${t.logo} is null) = (${t.logoWidth} is null)
        and (${t.logo} is null) = (${t.logoHeight} is null)`,
    ),
    check("tenant_brand_main_color", sql`${t.mainColor} ~ '^#[0-9a-f]{6}$'`),
    check("tenant_brand_menu_color", sql`${t.menuColor} ~ '^#[0-9a-f]{6}$'`),
    check("tenant_brand_logo_size", sql`${t.logo} is null or octet_length(${t.logo}) <= 524288`),
  ],
);
