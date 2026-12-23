import { type SQL, sql } from "drizzle-orm";
import { tenant } from "../db/schema/index.js";

type Row = typeof tenant.$inferSelect;

// What a tenant may do now (docs/STATE_MACHINES.md section 35), worked out when
// read, never stored:
//
// - active: everything;
// - closed: its people may sign in and export its records, and nothing else
//   (src/tenancy/closed.ts), since `closed_from` came. No job starts one;
// - suspended: nothing at all, for abuse or a security problem. It wins.
export type TenantState = "active" | "closed" | "suspended";

export function stateOf(t: Pick<Row, "status" | "closedFrom">, now = Date.now()): TenantState {
  if (t.status === "suspended") return "suspended";
  return t.closedFrom !== null && t.closedFrom.getTime() <= now ? "closed" : "active";
}

// When a tenant closes or closed, and what its people are told of it.
export const closingOf = (t: Pick<Row, "closedFrom" | "closedReason" | "recordsKeptUntil">) =>
  t.closedFrom === null || t.closedReason === null
    ? null
    : {
        from: t.closedFrom.toISOString(),
        reason: t.closedReason,
        recordsKeptUntil: t.recordsKeptUntil?.toISOString() ?? null,
      };

// What the audit row of a closing or a reopening says.
export const closureAudit = (before: Row, after: Row) => ({
  tenantId: before.id,
  from: after.closedFrom?.toISOString(),
  reason: after.closedReason ?? undefined,
  recordsKeptUntil: after.recordsKeptUntil?.toISOString(),
  previousFrom: before.closedFrom?.toISOString(),
  previousReason: before.closedReason ?? undefined,
});

// Whether a tenant is active, in SQL, on a tenant row under the alias given.
export const isActiveSql = (alias: SQL) =>
  sql`(${alias}.status = 'active' and (${alias}.closed_from is null or ${alias}.closed_from > now()))`;

// A row of a tenant that is closed or suspended: its records are kept as they
// are, so what deletes old rows of every tenant leaves them alone. tenantColumn
// names the row's tenant_id.
export const isKeptSql = (tenantColumn: SQL) =>
  sql`(${tenantColumn} is not null and ${tenantColumn} in (
    select kept.id from ${tenant} kept where not ${isActiveSql(sql`kept`)}))`;
