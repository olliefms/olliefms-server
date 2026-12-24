import { inArray } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { tenant } from "../db/schema/index.js";
import { DEFAULT_TENANT_ID } from "./context.js";
import { forgetTenant, knownTenantIds } from "./urls.js";

// Drops what this process keeps of tenants whose row is gone: visitors' demos,
// the only ones that go. Called now and then on each instance (src/boot.ts).
export async function forgetGoneTenants(db: Db): Promise<number> {
  const ids = knownTenantIds().filter((id) => id !== DEFAULT_TENANT_ID);
  if (!ids.length) return 0;
  const there = await db.select({ id: tenant.id }).from(tenant).where(inArray(tenant.id, ids));
  const here = new Set(there.map((t) => t.id));
  const gone = ids.filter((id) => !here.has(id));
  for (const id of gone) forgetTenant(id);
  return gone.length;
}
