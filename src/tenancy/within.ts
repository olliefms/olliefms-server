import { sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { requireTenantId, runInTenant } from "./context.js";

// Part of a transaction as another tenant, so a change there and the caller's
// audit row in its own tenant commit together. Row-level security, the
// tenant_id default and the per-tenant locks all read the connection's
// app.tenant_id (src/db/client.ts), changed here for this transaction only: it
// goes back when fn is done, and with the transaction whatever happens.
//
// It lets its caller act in a tenant it is not in, so only the operator's API
// (src/tenancy/routes.ts) uses it: test/unit/tenancy-boundary.test.ts lists who may.
export async function inTenantOf<T>(tx: Tx, tenantId: string, fn: () => Promise<T>): Promise<T> {
  const own = requireTenantId();
  const enter = (id: string) => tx.execute(sql`select set_config('app.tenant_id', ${id}, true)`);
  await enter(tenantId);
  const result = await runInTenant(tenantId, fn);
  // Not after a failure: the transaction may be aborted, and is the caller's to end.
  await enter(own);
  return result;
}
