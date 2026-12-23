import { index, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { uuidv7 } from "../../ids.js";
import { tenantId } from "./tenant.js";

// What `olliefms v2 import` wrote (docs/operations/v2-migration.md). One row
// per v3 row it made, and one per v2 record that made none, so every v2 record
// can be found: which v3 record it became, or that it became none, with the
// record as v2 had it. Written and deleted only by src/v2import/apply.ts.
export const v2ImportRecord = pgTable(
  "v2_import_record",
  {
    tenantId: tenantId(),
    id: uuid("id")
      .primaryKey()
      .$defaultFn(() => uuidv7()),
    // The v2 table and id. Null: a v3 row with no v2 record of its own (a
    // customer, which v2 kept as a name on each load).
    v2Table: text("v2_table"),
    v2Id: text("v2_id"),
    // The record as exported, on one row per v2 record.
    source: jsonb("source").$type<Record<string, unknown>>(),
    v3Table: text("v3_table"),
    v3Id: uuid("v3_id"),
    // The v3 row's hash as imported, to tell on a second import whether
    // someone has changed it since.
    fingerprint: text("fingerprint"),
  },
  (t) => [
    index("v2_import_record_v2_idx").on(t.v2Id),
    uniqueIndex("v2_import_record_v3_unique").on(t.tenantId, t.v3Table, t.v3Id),
  ],
);
