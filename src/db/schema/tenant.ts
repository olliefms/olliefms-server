import { eq, sql } from "drizzle-orm";
import {
  boolean,
  check,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import type { Db } from "../client.js";

// Why a company is closed: it left, it stopped for a while, or it has not paid.
export const CLOSED_REASONS = ["canceled", "paused", "unpaid"] as const;
export type ClosedReason = (typeof CLOSED_REASONS)[number];

// Why a company is deleted: it asked, or the time its records were kept is over.
export const DELETE_REASONS = ["requested", "year-over"] as const;
export type DeleteReason = (typeof DELETE_REASONS)[number];

// A fleet this server serves (ADR 0002 section 5, docs/operations/tenancy.md).
// A self-hosted install has exactly one, `default` (DEFAULT_TENANT_ID in
// src/tenancy/context.ts), made by migration 0046. Every other table carries
// tenant_id and a row-level security policy that shows a connection only its
// own tenant's rows; this table and `settings` are the instance's own and have
// neither. Written only by src/tenancy/store.ts. Never deleted: a tenant no
// longer served is suspended. The one exception is a visitor's demo, whose slug
// is random (src/demo/visitors.ts).
export const tenant = pgTable(
  "tenant",
  {
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // A short name for the CLI (--tenant) and a multi-tenant provider:
    // lowercase letters, digits and hyphens.
    slug: text("slug").notNull(),
    // The fleet's display name.
    name: text("name").notNull(),
    // A suspended tenant is answered 403 tenant-suspended on every route and
    // its jobs are held.
    status: text("status", { enum: ["active", "suspended"] })
      .notNull()
      .default("active"),
    // A made-up company that anyone with its demo code may look around in
    // (src/demo). Said when it is made and never changed: a trigger refuses it
    // (migration 0100), so a real company cannot become one.
    demo: boolean("demo").notNull().default(false),
    // Set only on a demo made for one visitor (src/demo/visitors.ts): the last
    // moment it can exist. Its people sign in with no password, and it is deleted
    // by itself, so like demo it is said once and never changes (migration 0101).
    demoEndsAt: timestamp("demo_ends_at", { withTimezone: true }),
    // When all that is in it was there. Null: still being made.
    demoReadyAt: timestamp("demo_ready_at", { withTimezone: true }),
    // When somebody last used a visitor's demo. Null: nobody was given it yet.
    demoUsedAt: timestamp("demo_used_at", { withTimezone: true }),
    // When it was given to somebody, and a keyed hash of the network they came
    // from, so that one network can't take every place.
    demoGivenAt: timestamp("demo_given_at", { withTimezone: true }),
    demoNetwork: text("demo_network"),
    // The tenant's own public URL, where a multi-tenant provider serves it.
    // Null: PUBLIC_BASE_URL.
    baseUrl: text("base_url"),
    // From when only signing in and exporting work (src/tenancy/closed.ts): a
    // time to come is a company whose paid time is running out. Null: no end.
    closedFrom: timestamp("closed_from", { withTimezone: true }),
    closedReason: text("closed_reason", { enum: CLOSED_REASONS }),
    // What the company is told of how long its records are kept. Nothing is
    // deleted by itself when it comes (src/tenancy/deletion.ts).
    recordsKeptUntil: timestamp("records_kept_until", { withTimezone: true }),
    // From when the operator may delete the company for good, and why. Its
    // owners are warned first. Opening the company again clears all of them.
    deleteAfter: timestamp("delete_after", { withTimezone: true }),
    deleteReason: text("delete_reason", { enum: DELETE_REASONS }),
    // When the first warning was queued, and when the first one really went out
    // (src/email/send.ts): the week before deleting counts from the second.
    deleteNoticedAt: timestamp("delete_noticed_at", { withTimezone: true }),
    deleteWarnedAt: timestamp("delete_warned_at", { withTimezone: true }),
    deleteRemindedAt: timestamp("delete_reminded_at", { withTimezone: true }),
    // Deleting began, which nothing takes back: the row stays so that its slug
    // is never given to someone else.
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // Its rows and files are gone.
    deletionFinishedAt: timestamp("deletion_finished_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    uniqueIndex("tenant_slug_unique").on(t.slug),
    check("tenant_closed_reason", sql`${t.closedReason} in ('canceled', 'paused', 'unpaid')`),
    check(
      "tenant_closed_together",
      sql`(${t.closedFrom} is null) = (${t.closedReason} is null)
        and (${t.closedFrom} is not null or ${t.recordsKeptUntil} is null)`,
    ),
    check("tenant_records_kept_after_closing", sql`${t.recordsKeptUntil} > ${t.closedFrom}`),
    check("tenant_delete_reason", sql`${t.deleteReason} in ('requested', 'year-over')`),
    // The append-only tables let go of a tenant's rows only once deleted_at is
    // set (migration 0098), so what may set it is held here too.
    check(
      "tenant_delete_scheduled",
      sql`(${t.deleteAfter} is null) = (${t.deleteReason} is null)
        and (${t.deleteAfter} is null or ${t.closedFrom} is not null)
        and (${t.deleteAfter} is not null
          or (${t.deleteNoticedAt} is null and ${t.deleteWarnedAt} is null and ${t.deleteRemindedAt} is null and ${t.deletedAt} is null))
        and (${t.deletedAt} is null or (${t.deletedAt} >= ${t.deleteAfter} and ${t.deletedAt} >= ${t.closedFrom}))
        and (${t.deletedAt} is not null or ${t.deletionFinishedAt} is null)`,
    ),
    check("tenant_default_real", sql`not ${t.demo} or ${t.slug} <> 'default'`),
    check(
      "tenant_visitor_demo",
      sql`(${t.demoEndsAt} is null or ${t.demo}) and (${t.demoReadyAt} is null or ${t.demoEndsAt} is not null)
        and (${t.demoUsedAt} is null or ${t.demoReadyAt} is not null)
        and (${t.demoGivenAt} is null) = (${t.demoUsedAt} is null)
        and (${t.demoNetwork} is null or ${t.demoGivenAt} is not null)`,
    ),
    check("tenant_default_open", sql`${t.closedFrom} is null or ${t.slug} <> 'default'`),
    check("tenant_slug_format", sql`${t.slug} ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'`),
    check("tenant_status", sql`${t.status} in ('active', 'suspended')`),
  ],
);

// The tenant column every tenant table starts with. Its default is the
// connection's tenant (ollie_current_tenant(), migration 0046, which reads
// app.tenant_id as src/db/client.ts sets it), so an insert
// names no tenant; an insert with none in context fails on NOT NULL rather
// than landing in some tenant.
export const TENANT_DEFAULT = sql`ollie_current_tenant()`;

// tenant_id in an index of a table that does not declare the column: every
// tenant table has it (migration 0046), but drizzle declares it only where a
// key or a query needs it, so rows read through drizzle never carry it and no
// API answer can leak it.
export const TENANT_COLUMN = sql`tenant_id`;

export const tenantId = () =>
  uuid("tenant_id")
    .notNull()
    .default(TENANT_DEFAULT)
    .references(() => tenant.id);

// For the few tables where a row may belong to the instance rather than a
// tenant (job, admin_audit): null there means instance-level, seen only by
// system work.
export const optionalTenantId = () =>
  uuid("tenant_id")
    .default(TENANT_DEFAULT)
    .references(() => tenant.id);

// A tenant's own stored values: what a fleet sets for itself (its document
// defaults, the compliance scan's last day per zone). The instance's own
// values (install id, Web Push keys) stay in `settings`.
export const tenantSetting = pgTable(
  "tenant_setting",
  {
    tenantId: tenantId(),
    key: text("key").notNull(),
    value: jsonb("value").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.key] })],
);

// Read and write the connection's tenant's value: row-level security keeps the
// read to that tenant, and the insert takes it as its default.
export async function getTenantSetting<T>(db: Pick<Db, "select">, key: string): Promise<T | null> {
  const [row] = await db
    .select({ value: tenantSetting.value })
    .from(tenantSetting)
    .where(eq(tenantSetting.key, key));
  return row ? (row.value as T) : null;
}

// null takes the value away: the column holds no nulls.
export async function setTenantSetting(
  db: Pick<Db, "insert" | "delete">,
  key: string,
  value: unknown,
): Promise<void> {
  if (value === null) {
    await db.delete(tenantSetting).where(eq(tenantSetting.key, key));
    return;
  }
  await db
    .insert(tenantSetting)
    .values({ key, value })
    .onConflictDoUpdate({
      target: [tenantSetting.tenantId, tenantSetting.key],
      set: { value, updatedAt: new Date() },
    });
}
