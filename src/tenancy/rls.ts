import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";

// Postgres skips row-level security for a superuser and for a role with
// BYPASSRLS, even on a table that forces it. A single-tenant server still works
// (it has one tenant's rows only) and warns; a multi-tenant one refuses to boot
// (docs/operations/tenancy.md, "Database role").
export async function rowSecurityBypassed(db: Pick<Db, "execute">): Promise<boolean> {
  const { rows } = await db.execute<{ bypass: boolean }>(
    sql`select (rolsuper or rolbypassrls) as bypass from pg_roles where rolname = current_user`,
  );
  return rows[0]?.bypass === true;
}

export const BYPASS_WARNING =
  "the database role is a superuser or has BYPASSRLS, so row-level security is not enforced; " +
  "fine for one tenant, but see docs/operations/tenancy.md (Database role)";

export const BYPASS_REFUSAL =
  "a tenancy provider is loaded but the database role is a superuser or has BYPASSRLS: " +
  "row-level security would not separate tenants (docs/operations/tenancy.md, Database role)";
