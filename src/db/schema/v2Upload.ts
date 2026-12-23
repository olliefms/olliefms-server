import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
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

// A v2 export a company sends through the API to import it by itself
// (docs/operations/v2-migration.md). Code: src/v2import/uploads.ts, runs.ts.

const at = (name: string) => timestamp(name, { withTimezone: true });

// What was said of the export before its bytes came. One at a time.
export const v2Upload = pgTable(
  "v2_upload",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // The export's manifest, each table with the parts it was cut into.
    manifest: jsonb("manifest").$type<Record<string, unknown>>().notNull(),
    // Hash of all of the above and the list of files: the same export again
    // keeps what was received.
    digest: text("digest").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdAt: at("created_at").notNull().defaultNow(),
    // Sent, or last tried. It is deleted a while after (src/v2import/jobs.ts).
    usedAt: at("used_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("v2_upload_one").on(t.tenantId)],
);

// The pieces of it, by the hash of their bytes, which are in the document
// store: v2's files, and tables cut into parts.
export const v2UploadPart = pgTable(
  "v2_upload_part",
  {
    tenantId: tenantId(),
    sha256: text("sha256").notNull(),
    size: bigint("size", { mode: "number" }).notNull(),
    // What the bytes are, once received; null for a type v3 does not keep.
    mediaType: text("media_type"),
    // Null: still to come, or, larger than a part may be, never.
    receivedAt: at("received_at"),
    // No longer part of the export: its file is to be deleted, unless a
    // document names it (sweepDropped), and then this row. Also the PDFs an
    // import makes, which nothing else names until it commits.
    droppedAt: at("dropped_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.sha256] }),
    check("v2_upload_part_sha256_form", sql`${t.sha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const V2_RUN_KINDS = ["trial", "import"] as const;
export const V2_RUN_STATUSES = ["queued", "running", "succeeded", "failed"] as const;

// Each trial run and import asked for through the API, and how it ended.
export const v2ImportRun = pgTable(
  "v2_import_run",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    kind: text("kind", { enum: V2_RUN_KINDS }).notNull(),
    status: text("status", { enum: V2_RUN_STATUSES }).notNull().default("queued"),
    uploadDigest: text("upload_digest").notNull(),
    options: jsonb("options").$type<Record<string, unknown>>().notNull(),
    // An import: the trial run it carries out. That can be gone.
    trialId: uuid("trial_id"),
    failure: jsonb("failure").$type<{ reason: string; detail: string }>(),
    // The totals, small; and every line of the report.
    summary: jsonb("summary").$type<Record<string, unknown>>(),
    report: jsonb("report").$type<Record<string, unknown>>(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => principal.id),
    createdClientId: text("created_client_id"),
    createdAt: at("created_at").notNull().defaultNow(),
    startedAt: at("started_at"),
    finishedAt: at("finished_at"),
  },
  (t) => [
    index("v2_import_run_tenant_idx").on(t.tenantId, t.id),
    // One at a time.
    uniqueIndex("v2_import_run_active").on(t.tenantId).where(sql`${t.status} in ('queued', 'running')`),
    check("v2_import_run_kind_known", sql`${t.kind} in ('trial', 'import')`),
    check("v2_import_run_status_known", sql`${t.status} in ('queued', 'running', 'succeeded', 'failed')`),
    check(
      "v2_import_run_ended",
      sql`(${t.status} in ('succeeded', 'failed')) = (${t.finishedAt} is not null) and (${t.status} = 'failed') = (${t.failure} is not null)`,
    ),
  ],
);
