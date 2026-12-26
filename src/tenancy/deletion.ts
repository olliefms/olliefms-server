import { and, eq, gt, isNull, lte, sql } from "drizzle-orm";
import { refused } from "../cli/errors.js";
import type { Db, Tx } from "../db/client.js";
import { blob, job, tenant } from "../db/schema/index.js";
import type { BlobStore } from "../documents/blobStore.js";
import { keepUsageOfGone } from "../usage/meter.js";
import { DEFAULT_TENANT_ID, requireTenantId, runInTenant } from "./context.js";
import { stateOf } from "./state.js";
import { isVisitorDemo, type TenantRow } from "./store.js";

// Deleting a closed company for good (docs/design/closed-companies.md, DC1 to
// DC10). Only `olliefms tenant delete`, run on the server's host, comes here:
// no job and no request deletes a company. The one exception is a demo made for
// a visitor, which ends by itself (endVisitorDemo; src/demo/visitors.ts). In three steps, each of which can be
// run again after a failure:
//
// 1. begin: the tenant row says deleted, and every process answers 404 for it;
// 2. deleteFiles: everything in the tenant's own part of the store;
// 3. deleteRows: every row of every table, in one transaction.

export const DELETION_EMAIL = "company.deletion";
export const DAY_MS = 86_400_000;
// How long before the deletion the owners must have been told.
export const NOTICE_DAYS = 7;

// Why the tenant may not be deleted now, in words; none: it may. toldOn: the
// day the operator told the company in some other way than the server's email.
export function deletionBlockers(t: TenantRow, toldOn: Date | null, now = Date.now()): string[] {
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
  if (t.deleteWarnedAt === null) why.push(`no warning by email went out to its owners: wait for one, ${or}`);
  else if (t.deleteWarnedAt.getTime() > limit)
    why.push(`its owners were warned less than ${NOTICE_DAYS} days ago`);
  return why;
}

// Whether a warning queued then is still about a deletion that is planned: the
// company may have been opened again before it went out. In its own tenant.
export async function warningStands(db: Pick<Db, "select">, queuedAt: Date): Promise<boolean> {
  const [t] = await db.select().from(tenant).where(eq(tenant.id, requireTenantId()));
  return (
    t !== undefined &&
    stateOf(t) === "closed" &&
    t.deleteAfter !== null &&
    t.deleteNoticedAt !== null &&
    t.deleteNoticedAt <= queuedAt
  );
}

// A warning went out. The first one counts, by the database's clock.
export async function noteWarned(db: Pick<Db, "update">, queuedAt: Date): Promise<void> {
  await db
    .update(tenant)
    .set({ deleteWarnedAt: sql`now()` })
    .where(
      and(
        eq(tenant.id, requireTenantId()),
        isNull(tenant.deleteWarnedAt),
        // As precise as queuedAt is.
        lte(
          sql`date_trunc('milliseconds', ${tenant.deleteNoticedAt})`,
          sql`${queuedAt.toISOString()}::timestamptz`,
        ),
      ),
    );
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

// Files its documents name, and how many of those the store does not have.
export type FilesHeld = { recorded: number; missing: number; files: number };

export async function filesHeld(db: Pick<Db, "select">, store: BlobStore, id: string): Promise<FilesHeld> {
  notDefault(id);
  return runInTenant(id, async () => {
    const stored = new Set<string>();
    for await (const { sha256 } of store.list()) stored.add(sha256);
    const named = await db.select({ sha256: blob.sha256 }).from(blob);
    return {
      recorded: named.length,
      missing: named.filter((b) => !stored.has(b.sha256)).length,
      files: stored.size,
    };
  });
}

export type Holdings = FilesHeld & { tables: Array<{ table: string; rows: number }> };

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
    return { tables, ...(await filesHeld(db, store, id)) };
  });
}

// Its files sit beside every other tenant's, so nothing here may run as it.
function notDefault(id: string): void {
  if (id === DEFAULT_TENANT_ID) throw new Error("the default tenant cannot be deleted");
}

// Step 1. The caller has checked the blockers on this row, which it holds locked.
// The base URL stays with the slug: neither address is given to anyone else.
export async function beginDeletion(tx: Tx, t: TenantRow): Promise<void> {
  notDefault(t.id);
  if (t.deletedAt !== null) return;
  await tx.update(tenant).set({ deletedAt: sql`now()`, name: "(deleted)" }).where(eq(tenant.id, t.id));
}

// Step 1 for a demo made for a visitor, without notice or waiting: nobody's
// records are in it. The conditions are in the statement itself, so that no
// other tenant can be deleted from here, whatever the caller believes. False:
// it was not one, or its deletion had begun.
export async function endVisitorDemo(tx: Tx | Db, id: string): Promise<boolean> {
  notDefault(id);
  const ended = await tx
    .update(tenant)
    .set({
      name: "(deleted)",
      closedFrom: sql`now()`,
      closedReason: "canceled",
      recordsKeptUntil: null,
      deleteAfter: sql`now()`,
      deleteReason: "requested",
      deletedAt: sql`now()`,
    })
    .where(and(eq(tenant.id, id), isVisitorDemo, isNull(tenant.deletedAt)))
    .returning({ id: tenant.id });
  return ended.length > 0;
}

// Step 3, all or nothing. The row lock waits for whoever is still writing to
// the tenant, since every row refers to it, and holds new writers off.
export async function deleteRows(db: Db, id: string): Promise<{ rows: number; tables: number }> {
  notDefault(id);
  return runInTenant(id, () =>
    db.transaction(async (tx) => {
      const [row] = await tx.select().from(tenant).where(eq(tenant.id, id)).for("update");
      if (!row || stateOf(row) !== "deleted") throw new Error("the tenant is not being deleted");
      await keepUsageOfGone(tx);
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

const JOB_WAIT_MS = 10 * 60_000;

// Waits for the tenant's jobs that were running when it was marked deleted; none
// is started since (src/jobs/queue.ts). What one writes at its end would stay.
export async function jobsDone(db: Db, id: string, waitMs = JOB_WAIT_MS): Promise<void> {
  const until = Date.now() + waitMs;
  for (;;) {
    const running = await runInTenant(id, () =>
      db
        .select({ kind: job.kind })
        .from(job)
        .where(and(eq(job.status, "running"), gt(job.lockedUntil, sql`now()`)))
        .limit(1),
    );
    if (running.length === 0) return;
    if (Date.now() >= until)
      throw refused(
        "jobs-running",
        `its job ${running[0]?.kind} is still running: run the command again later`,
      );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

// Step 2. Fails when a file could not be deleted: run again, it takes the rest.
export async function deleteFiles(store: BlobStore, id: string): Promise<number> {
  notDefault(id);
  return runInTenant(id, async () => {
    let files = 0;
    for await (const _ of store.list()) files += 1;
    await store.wipe();
    for await (const _ of store.list()) throw new Error("the document store still holds files of the tenant");
    return files;
  });
}

export async function finishDeletion(tx: Tx, id: string): Promise<void> {
  await tx.update(tenant).set({ deletionFinishedAt: sql`now()` }).where(eq(tenant.id, id));
}
