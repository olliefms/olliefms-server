import { asc, eq } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { tenant } from "../db/schema/index.js";
import { runInTenant } from "./context.js";

// Every write to the tenant table (docs/operations/tenancy.md). The table has no
// row-level security: it is the instance's list of whom it serves.

export type TenantRow = typeof tenant.$inferSelect;

export const TENANT_SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export async function listTenants(db: Pick<Db, "select">): Promise<TenantRow[]> {
  return db.select().from(tenant).orderBy(asc(tenant.createdAt), asc(tenant.id));
}

export async function activeTenants(db: Pick<Db, "select">): Promise<TenantRow[]> {
  return (await listTenants(db)).filter((t) => t.status === "active");
}

export async function findTenant(db: Pick<Db, "select">, id: string): Promise<TenantRow | undefined> {
  const [row] = await db.select().from(tenant).where(eq(tenant.id, id));
  return row;
}

export async function findTenantBySlug(db: Pick<Db, "select">, slug: string): Promise<TenantRow | undefined> {
  const [row] = await db.select().from(tenant).where(eq(tenant.slug, slug));
  return row;
}

export async function createTenant(
  tx: Tx | Db,
  input: { slug: string; name: string; baseUrl?: string | null },
): Promise<TenantRow> {
  const [row] = await tx
    .insert(tenant)
    .values({ slug: input.slug, name: input.name, baseUrl: input.baseUrl ?? null })
    .returning();
  if (!row) throw new Error("tenant insert returned no row");
  return row;
}

export async function setTenantStatus(
  tx: Tx | Db,
  id: string,
  status: TenantRow["status"],
): Promise<TenantRow | undefined> {
  const [row] = await tx.update(tenant).set({ status }).where(eq(tenant.id, id)).returning();
  return row;
}

// Runs fn once per active tenant, as that tenant, one after another: for an
// instance-level job whose work is per tenant (the compliance scan).
export async function forEachTenant(
  db: Pick<Db, "select">,
  fn: (t: TenantRow) => Promise<void>,
): Promise<void> {
  for (const t of await activeTenants(db)) await runInTenant(t.id, () => fn(t));
}
