import { and, arrayContains, eq, gte, sql } from "drizzle-orm";
import { isRealEmail } from "../core/auth/email.js";
import type { Db, Tx } from "../db/client.js";
import { user } from "../db/schema/auth.js";
import { emailMessage, principal, tenant } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { DEFAULT_TENANT_ID, runInTenant } from "./context.js";
import { stateOf } from "./state.js";
import type { TenantRow } from "./store.js";

// Deleting a closed company for good (docs/design/closed-companies.md, DC1 to
// DC10). Only `olliefms tenant delete`, run on the server's host, comes here:
// no job and no request deletes a company. In three steps, each of which can be
// run again after a failure:
//
// 1. begin: the tenant row says deleted, and every process answers 404 for it;
// 2. deleteRows: every row of every table, in one transaction;
// 3. deleteFiles: every file in the tenant's own part of the store.

export const DELETION_EMAIL = "company.deletion";
export const DAY_MS = 86_400_000;
// How long before the deletion the owners must have been told.
export const NOTICE_DAYS = 7;

// The email addresses of a company's active owners, as the tenant.
export async function ownerAddresses(db: Pick<Db, "select">): Promise<string[]> {
  const rows = await db
    .select({ email: user.email })
    .from(user)
    .innerJoin(principal, eq(principal.id, user.id))
    .where(
      and(eq(user.status, "active"), eq(principal.status, "active"), arrayContains(user.roles, ["owner"])),
    );
  return [...new Set(rows.map((r) => r.email.toLowerCase()).filter(isRealEmail))].sort();
}

// Why the tenant may not be deleted now, in words; none: it may. toldOn: the
// day the operator told the company in some other way than the server's email.
export async function deletionBlockers(
  db: Db,
  t: TenantRow,
  toldOn: Date | null,
  now = Date.now(),
): Promise<string[]> {
  if (t.id === DEFAULT_TENANT_ID) return ["the default tenant cannot be deleted"];
  // Begun before: nothing is left to protect, only to finish.
  if (t.deletedAt !== null) return [];
  if (t.closedFrom === null || t.closedFrom.getTime() > now) return ["the tenant is not closed"];
  if (t.deleteAfter === null) return ["no deletion is scheduled (olliefms tenant deletion schedule)"];
  const why: string[] = [];
  if (t.deleteAfter.getTime() > now)
    why.push(`it may be deleted from ${t.deleteAfter.toISOString()}, not before`);
  const limit = now - NOTICE_DAYS * DAY_MS;
  if (toldOn !== null) {
    if (toldOn.getTime() > limit) why.push(`the company was told less than ${NOTICE_DAYS} days ago`);
    if (toldOn < t.closedFrom) why.push("the company was told before it closed");
    return why;
  }
  const or = "or tell the company yourself and give the day with --told-on";
  if (t.deleteNoticedAt === null) {
    why.push(`its owners were not warned by email: wait for it, ${or}`);
    return why;
  }
  if (t.deleteNoticedAt.getTime() > limit)
    why.push(`its owners were warned less than ${NOTICE_DAYS} days ago`);
  // The log is pruned after a while; what it still holds must show one that went out.
  const since = t.deleteNoticedAt;
  const mails = await runInTenant(t.id, () =>
    db
      .select({ status: emailMessage.status })
      .from(emailMessage)
      .where(and(eq(emailMessage.purpose, DELETION_EMAIL), gte(emailMessage.createdAt, since))),
  );
  if (mails.length > 0 && !mails.some((m) => m.status === "sent"))
    why.push(`no warning by email reached an owner: ${or}`);
  return why;
}

type TableRef = { name: string; sql: string };

// Every table that holds tenants' rows, the modules' too, children before the
// tables they refer to. Read from the database, so a new table is never missed.
async function tenantTables(tx: Tx): Promise<TableRef[]> {
  const found = await tx.execute<{ oid: string; name: string }>(sql`
    select c.oid::text as oid, format('%I.%I', n.nspname, c.relname) as name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
    where c.relkind in ('r', 'p') and not c.relispartition and c.relpersistence = 'p'
      and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
    order by 2`);
  const links = await tx.execute<{ child: string; parent: string }>(sql`
    select conrelid::text as child, confrelid::text as parent from
      (select conrelid::oid, confrelid::oid from pg_constraint where contype = 'f') f
    where conrelid <> confrelid`);
  const left = new Map(found.rows.map((r) => [r.oid, r.name]));
  const order: TableRef[] = [];
  while (left.size > 0) {
    const free = [...left].filter(([oid]) => !links.rows.some((l) => l.parent === oid && left.has(l.child)));
    if (free.length === 0) throw new Error(`tables refer to each other in a circle: ${[...left.values()]}`);
    for (const [oid, name] of free) {
      left.delete(oid);
      order.push({ name, sql: name });
    }
  }
  // Deleting a money record notes it here, by trigger (migration 0068).
  const last = (t: TableRef) => (t.name === "public.ledger_dirty" ? 1 : 0);
  return order.sort((a, b) => last(a) - last(b));
}

export type Holdings = { tables: Array<{ table: string; rows: number }>; files: number };

// What the tenant has, counted, for the trial run.
export async function holdingsOf(db: Db, store: BlobStore, id: string): Promise<Holdings> {
  notDefault(id);
  return runInTenant(id, async () => {
    const tables = await db.transaction(async (tx) => {
      const counted: Holdings["tables"] = [];
      for (const t of await tenantTables(tx)) {
        const { rows } = await tx.execute<{ n: string }>(
          sql`select count(*) as n from ${sql.raw(t.sql)} where tenant_id = ${id}`,
        );
        const n = Number(rows[0]?.n ?? 0);
        if (n > 0) counted.push({ table: t.name, rows: n });
      }
      return counted.sort((a, b) => a.table.localeCompare(b.table));
    });
    let files = 0;
    for await (const _ of store.list()) files += 1;
    return { tables, files };
  });
}

// Its files sit beside every other tenant's, so nothing here may run as it.
function notDefault(id: string): void {
  if (id === DEFAULT_TENANT_ID) throw new Error("the default tenant cannot be deleted");
}

// Step 1. The caller has checked the blockers on this row, which it holds locked.
export async function beginDeletion(tx: Tx, t: TenantRow): Promise<void> {
  notDefault(t.id);
  if (t.deletedAt !== null) return;
  await tx
    .update(tenant)
    .set({ deletedAt: sql`now()`, name: "(deleted)", baseUrl: null })
    .where(eq(tenant.id, t.id));
}

// Step 2, all or nothing. The row lock waits for whoever is still writing to
// the tenant, since every row refers to it, and holds new writers off.
export async function deleteRows(db: Db, id: string): Promise<{ rows: number; tables: number }> {
  notDefault(id);
  return runInTenant(id, () =>
    db.transaction(async (tx) => {
      const [row] = await tx.select().from(tenant).where(eq(tenant.id, id)).for("update");
      if (!row || stateOf(row) !== "deleted") throw new Error("the tenant is not being deleted");
      const tables = await tenantTables(tx);
      let rows = 0;
      let touched = 0;
      for (const t of tables) {
        const done = await tx.execute(sql`delete from ${sql.raw(t.sql)} where tenant_id = ${id}`);
        rows += done.rowCount ?? 0;
        if (done.rowCount) touched += 1;
      }
      for (const t of tables) {
        const left = await tx.execute(sql`select 1 from ${sql.raw(t.sql)} where tenant_id = ${id} limit 1`);
        if (left.rows.length > 0) throw new Error(`${t.name} still holds rows of the tenant`);
      }
      return { rows, tables: touched };
    }),
  );
}

const AT_ONCE = 8;

// Step 3. Fails when a file could not be deleted: run again, it takes the rest.
export async function deleteFiles(store: BlobStore, id: string): Promise<number> {
  notDefault(id);
  return runInTenant(id, async () => {
    const keys: string[] = [];
    for await (const { sha256 } of store.list()) keys.push(sha256);
    for (let i = 0; i < keys.length; i += AT_ONCE)
      await Promise.all(keys.slice(i, i + AT_ONCE).map((k) => store.delete(k)));
    for await (const _ of store.list()) throw new Error("the document store still holds files of the tenant");
    return keys.length;
  });
}

export async function finishDeletion(tx: Tx, id: string): Promise<void> {
  await tx.update(tenant).set({ deletionFinishedAt: sql`now()` }).where(eq(tenant.id, id));
}
