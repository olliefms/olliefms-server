import { and, asc, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { tenant } from "../db/schema/index.js";
import type { ClosedReason, DeleteReason } from "../db/schema/tenant.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { runInTenant } from "./context.js";
import { isActiveSql } from "./state.js";

// Every write to the tenant table (docs/operations/tenancy.md). The table has no
// row-level security: it is the instance's list of whom it serves.

export type TenantRow = typeof tenant.$inferSelect;

export const TENANT_SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export async function listTenants(db: Pick<Db, "select">): Promise<TenantRow[]> {
  return db.select().from(tenant).orderBy(asc(tenant.createdAt), asc(tenant.id));
}

// One page of the list, in id order, one more than limit when there is more.
export async function pageTenants(
  db: Pick<Db, "select">,
  q: Paging & { after?: string },
): Promise<Listed<TenantRow>> {
  const rows = await db
    .select()
    .from(tenant)
    .where(q.after === undefined ? undefined : gt(tenant.id, q.after))
    .orderBy(asc(tenant.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, tenant, undefined) };
}

export async function activeTenants(db: Pick<Db, "select">): Promise<TenantRow[]> {
  // The database's clock, as the job claim reads it.
  return db
    .select()
    .from(tenant)
    .where(isActiveSql(sql`${tenant}`))
    .orderBy(asc(tenant.createdAt), asc(tenant.id));
}

export async function findTenant(db: Pick<Db, "select">, id: string): Promise<TenantRow | undefined> {
  const [row] = await db.select().from(tenant).where(eq(tenant.id, id));
  return row;
}

export async function findTenantBySlug(db: Pick<Db, "select">, slug: string): Promise<TenantRow | undefined> {
  const [row] = await db.select().from(tenant).where(eq(tenant.slug, slug));
  return row;
}

export async function lockTenantBySlug(tx: Tx, slug: string): Promise<TenantRow | undefined> {
  const [row] = await tx.select().from(tenant).where(eq(tenant.slug, slug)).for("no key update");
  return row;
}

export async function createTenant(
  tx: Tx | Db,
  input: { slug: string; name: string; baseUrl?: string | null; demo?: boolean; demoEndsAt?: Date },
): Promise<TenantRow> {
  const [row] = await tx
    .insert(tenant)
    .values({
      slug: input.slug,
      name: input.name,
      baseUrl: input.baseUrl ?? null,
      demo: input.demo ?? false,
      demoEndsAt: input.demoEndsAt ?? null,
    })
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

export type Closure = {
  from: Date;
  reason: ClosedReason;
  recordsKeptUntil: Date | null;
};

const NO_DELETION = {
  deleteAfter: null,
  deleteReason: null,
  deleteNoticedAt: null,
  deleteWarnedAt: null,
  deleteRemindedAt: null,
} as const;

// Null calls it off. Either way nobody has been warned of it yet.
export async function setTenantDeletion(
  tx: Tx,
  id: string,
  deletion: { after: Date; reason: DeleteReason } | null,
): Promise<TenantRow> {
  const [row] = await tx
    .update(tenant)
    .set({
      ...NO_DELETION,
      ...(deletion ? { deleteAfter: deletion.after, deleteReason: deletion.reason } : {}),
    })
    .where(eq(tenant.id, id))
    .returning();
  if (!row) throw new Error("tenant update returned no row");
  return row;
}

// Null opens the tenant again. A deletion was scheduled on the terms it
// replaces, so it is called off.
export async function setTenantClosure(tx: Tx, id: string, closure: Closure | null): Promise<TenantRow> {
  const [row] = await tx
    .update(tenant)
    .set({
      closedFrom: closure?.from ?? null,
      closedReason: closure?.reason ?? null,
      recordsKeptUntil: closure?.recordsKeptUntil ?? null,
      ...NO_DELETION,
    })
    .where(eq(tenant.id, id))
    .returning();
  if (!row) throw new Error("tenant update returned no row");
  return row;
}

// Demos made for a visitor (src/demo/visitors.ts), deleted ones not yet cleared
// away too.
export const isVisitorDemo = and(eq(tenant.demo, true), isNotNull(tenant.demoEndsAt));

export async function visitorDemos(db: Pick<Db, "select">): Promise<TenantRow[]> {
  return db.select().from(tenant).where(isVisitorDemo).orderBy(asc(tenant.createdAt), asc(tenant.id));
}

// Somebody is using a visitor's demo they were given. Written at most once a minute.
export async function noteDemoUsed(db: Pick<Db, "update">, id: string): Promise<void> {
  await db
    .update(tenant)
    .set({ demoUsedAt: sql`now()` })
    .where(
      and(
        eq(tenant.id, id),
        isVisitorDemo,
        isNull(tenant.deletedAt),
        sql`${tenant.demoUsedAt} < now() - interval '1 minute'`,
      ),
    );
}

// Everything a visitor's demo starts with is there.
export async function noteDemoReady(db: Pick<Db, "update">, id: string): Promise<void> {
  await db
    .update(tenant)
    .set({ demoReadyAt: sql`now()` })
    .where(and(eq(tenant.id, id), isVisitorDemo, isNull(tenant.deletedAt)));
}

// Gives a demo that stands ready to the caller alone, noting their network's hash.
export async function takeReadyDemo(
  db: Db | Tx,
  madeSince: Date,
  network: string | null,
): Promise<TenantRow | undefined> {
  const next = db
    .select({ id: tenant.id })
    .from(tenant)
    .where(
      and(
        isVisitorDemo,
        isNotNull(tenant.demoReadyAt),
        isNull(tenant.demoUsedAt),
        isNull(tenant.deletedAt),
        eq(tenant.status, "active"),
        gt(tenant.createdAt, madeSince),
      ),
    )
    .orderBy(asc(tenant.createdAt))
    .limit(1)
    .for("update", { skipLocked: true });
  const [row] = await db
    .update(tenant)
    .set({ demoUsedAt: sql`now()`, demoGivenAt: sql`now()`, demoNetwork: network })
    .where(eq(tenant.id, sql`(${next})`))
    .returning();
  return row;
}

// The row of a visitor's demo whose records are gone. A trigger refuses any other.
export async function dropVisitorDemo(tx: Tx | Db, id: string): Promise<void> {
  await tx.delete(tenant).where(and(eq(tenant.id, id), isVisitorDemo, isNotNull(tenant.deletedAt)));
}

// Runs fn once per active tenant, as that tenant, one after another: for an
// instance-level job whose work is per tenant (the compliance scan).
export async function forEachTenant(
  db: Pick<Db, "select">,
  fn: (t: TenantRow) => Promise<void>,
): Promise<void> {
  for (const t of await activeTenants(db)) await runInTenant(t.id, () => fn(t));
}

// The same for closed and suspended tenants too: deleting what has a time limit
// goes on there (docs/design/closed-companies.md, CC11).
export async function forEveryTenant(
  db: Pick<Db, "select">,
  fn: (t: TenantRow) => Promise<void>,
): Promise<void> {
  const all = await db
    .select()
    .from(tenant)
    .where(isNull(tenant.deletedAt))
    .orderBy(asc(tenant.createdAt), asc(tenant.id));
  for (const t of all) await runInTenant(t.id, () => fn(t));
}
