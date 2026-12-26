import { sql } from "drizzle-orm";
import { bigint, check, date, pgTable, primaryKey, text } from "drizzle-orm/pg-core";
import { tenantId } from "./tenant.js";

// What of a company's use costs whoever runs the server money, or could
// (docs/design/usage.md). The first six are added up as they happen, the last
// two measured once a day (src/usage/measure.ts).
export const COUNTED_USAGE = [
  "requests",
  "server_ms",
  "sent_bytes",
  "map_requests",
  "address_lookups",
  "emails",
] as const;
export const MEASURED_USAGE = ["file_bytes", "database_bytes"] as const;
export const USAGE_KINDS = [...COUNTED_USAGE, ...MEASURED_USAGE] as const;
export type CountedUsage = (typeof COUNTED_USAGE)[number];
export type UsageKind = (typeof USAGE_KINDS)[number];

// One number for a company, a day (UTC) and a kind. Never who, what or when
// within the day.
export const tenantUsage = pgTable(
  "tenant_usage",
  {
    tenantId: tenantId(),
    day: date("day", { mode: "string" }).notNull(),
    kind: text("kind", { enum: USAGE_KINDS }).notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.day, t.kind] }),
    check(
      "tenant_usage_kind_known",
      sql`${t.kind} in (${sql.raw(USAGE_KINDS.map((k) => `'${k}'`).join(", "))})`,
    ),
    check("tenant_usage_amount", sql`${t.amount} >= 0`),
  ],
);
