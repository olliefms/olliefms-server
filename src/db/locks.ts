import { type SQL, sql } from "drizzle-orm";
import { DEFAULT_TENANT_ID } from "../tenancy/context.js";

// Advisory locks that used to be one per instance (the events, fleet and
// terminal write locks, the identity provider's owner, seed and registration
// locks) are one per tenant: tenants never wait on each other's writes. The key
// is the lock's constant for the default tenant, and for system work with no
// tenant, so a single-tenant install takes exactly the locks it always did;
// any other tenant gets a 64-bit hash of its id and the constant. A collision
// between two tenants' keys only makes one wait on the other, never wrong.
const TENANT = sql`coalesce(current_setting('app.tenant_id', true), '')`;

export function tenantLockKey(lock: number): SQL {
  return sql`(case when ${TENANT} in ('', ${DEFAULT_TENANT_ID}) then ${lock}::bigint
    else hashtextextended(${TENANT} || ':' || ${String(lock)}, 0) end)`;
}

// The same rule for a two-part lock whose second part is a hash of text (the
// blob lock, keyed by a file's hash).
export function tenantLockPart(text: string): SQL {
  return sql`hashtext(case when ${TENANT} in ('', ${DEFAULT_TENANT_ID}) then ${text}
    else ${TENANT} || ':' || ${text} end)`;
}

type Executor = { execute(query: SQL): Promise<unknown> };

export const lockForTenant = (tx: Executor, lock: number) =>
  tx.execute(sql`select pg_advisory_xact_lock(${tenantLockKey(lock)})`);

export const lockForTenantShared = (tx: Executor, lock: number) =>
  tx.execute(sql`select pg_advisory_xact_lock_shared(${tenantLockKey(lock)})`);
