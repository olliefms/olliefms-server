import { type SQL, sql } from "drizzle-orm";
import type { tenant } from "../db/schema/index.js";

type Row = typeof tenant.$inferSelect;

// What a tenant may do now (docs/STATE_MACHINES.md section 35), worked out when
// read, never stored:
//
// - active: everything;
// - closed: its people may sign in and export its records, and nothing else
//   (src/tenancy/closed.ts), since `closed_from` came. No job starts one;
// - suspended: nothing at all, for abuse or a security problem. It wins;
// - deleted: gone for good, or going (src/tenancy/deletion.ts). Nothing leaves it.
export type TenantState = "active" | "closed" | "suspended" | "deleted";

export function stateOf(t: Pick<Row, "status" | "closedFrom" | "deletedAt">, now = Date.now()): TenantState {
  if (t.deletedAt !== null) return "deleted";
  if (t.status === "suspended") return "suspended";
  return t.closedFrom !== null && t.closedFrom.getTime() <= now ? "closed" : "active";
}

// As the operator sees it: deleting until every row and file is gone.
export const shownState = (t: Row): TenantState | "deleting" =>
  t.deletedAt !== null && t.deletionFinishedAt === null ? "deleting" : stateOf(t);

// When a tenant closes or closed, and what its people are told of it.
export const closingOf = (
  t: Pick<Row, "closedFrom" | "closedReason" | "recordsKeptUntil" | "deleteAfter" | "deleteReason">,
) =>
  t.closedFrom === null || t.closedReason === null
    ? null
    : {
        from: t.closedFrom.toISOString(),
        reason: t.closedReason,
        recordsKeptUntil: t.recordsKeptUntil?.toISOString() ?? null,
        deletion:
          t.deleteAfter === null || t.deleteReason === null
            ? null
            : { after: t.deleteAfter.toISOString(), reason: t.deleteReason },
      };

// What the audit row of a closing or a reopening says.
export const closureAudit = (before: Row, after: Row) => ({
  tenantId: before.id,
  from: after.closedFrom?.toISOString(),
  reason: after.closedReason ?? undefined,
  recordsKeptUntil: after.recordsKeptUntil?.toISOString(),
  previousFrom: before.closedFrom?.toISOString(),
  previousReason: before.closedReason ?? undefined,
  deletionCalledOff: before.deleteAfter !== null && after.deleteAfter === null ? true : undefined,
});

export const deletionAudit = (before: Row, after: Row) => ({
  tenantId: before.id,
  after: after.deleteAfter?.toISOString(),
  reason: after.deleteReason ?? undefined,
  previousAfter: before.deleteAfter?.toISOString(),
});

// Whether a tenant is active, in SQL, on a tenant row under the alias given.
export const isActiveSql = (alias: SQL) =>
  sql`(${alias}.status = 'active' and (${alias}.closed_from is null or ${alias}.closed_from > now()))`;
