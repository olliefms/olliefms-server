import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { getSetting, setSetting } from "../db/schema/settings.js";
import { enqueue } from "../jobs/queue.js";
import type { JobHandler } from "../jobs/runner.js";
import { asSystem } from "../tenancy/context.js";
import { utcDay } from "./meter.js";

// The usage.measure job: once a day, how much of the file store and of the
// database is each company's, and the end of numbers older than KEEP_DAYS.
// Boot queues it, one per install.
//
// A company's part of the database is its part of each table: Postgres says
// what the table takes with its indexes, and that is shared out by the size of
// the rows as stored. So the parts of all companies, and what is the server's
// own, add up to what the disk holds.

export const MEASURE_JOB = "usage.measure";
export const MEASURED_KEY = "usage.measured";
export type Measured = { at: string };
const KEEP_DAYS = 400;
const DAY_MS = 24 * 3600_000;

export const queueMeasure = (db: Db, runAfter = new Date()) =>
  // Instance-level: one job measures every tenant's.
  asSystem(() => enqueue(db, { kind: MEASURE_JOB, dedupeKey: MEASURE_JOB, maxAttempts: 5, runAfter }));

// At boot: a day after the last time, so that servers started one after another
// don't read every table each.
export async function queueMeasureAtBoot(db: Db): Promise<void> {
  const last = await getSetting<Measured>(db, MEASURED_KEY);
  await queueMeasure(db, new Date(Math.max(Date.now(), last ? Date.parse(last.at) + DAY_MS : 0)));
}

type Table = { schema: string; name: string; bytes: string; columns: string[] };

export async function measureUsage(db: Db, now = new Date()): Promise<void> {
  await asSystem(async () => {
    const tables = await db.execute<Table>(sql`
      select n.nspname as schema, c.relname as name, pg_total_relation_size(c.oid)::text as bytes,
        (select json_agg(a.attname order by a.attnum) from pg_attribute a
          where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema')
        and exists (select 1 from pg_attribute t
          where t.attrelid = c.oid and t.attname = 'tenant_id' and not t.attisdropped)
      order by 1, 2`);
    const bytes = new Map<string, number>();
    for (const t of tables.rows) {
      // The size of a value as stored, which reads no large one. 24: a row's header.
      const row = sql.join(
        t.columns.map((c) => sql`coalesce(pg_column_size(${sql.identifier(c)}), 0)`),
        sql` + `,
      );
      const parts = await db.execute<{ tenant: string | null; size: string }>(sql`
        select tenant_id as tenant, sum(24 + ${row})::text as size
        from ${sql.identifier(t.schema)}.${sql.identifier(t.name)} group by 1`);
      const all = parts.rows.reduce((sum, p) => sum + Number(p.size), 0);
      for (const p of parts.rows)
        if (p.tenant)
          bytes.set(p.tenant, (bytes.get(p.tenant) ?? 0) + (Number(t.bytes) * Number(p.size)) / all);
    }
    const parts = JSON.stringify([...bytes].map(([tenant, n]) => ({ tenant, bytes: Math.round(n) })));
    await db.execute(sql`
      insert into tenant_usage (tenant_id, day, kind, amount)
      select tenant.id, ${utcDay(now)}::date, k.kind,
        case k.kind when 'database_bytes' then coalesce(d.bytes, 0)
          else coalesce((select sum(size) from blob where blob.tenant_id = tenant.id), 0) end
      from tenant
      cross join (values ('file_bytes'), ('database_bytes')) as k(kind)
      left join jsonb_to_recordset(${parts}::jsonb) as d(tenant uuid, bytes bigint) on d.tenant = tenant.id
      where tenant.deleted_at is null
      order by 1, 3
      on conflict (tenant_id, day, kind) do update set amount = excluded.amount`);
    await db.execute(sql`
      insert into usage_total (day, kind, amount)
      values (${utcDay(now)}::date, 'database_bytes', pg_database_size(current_database()))
      on conflict (day, kind) do update set amount = excluded.amount`);
    const oldest = utcDay(new Date(now.getTime() - KEEP_DAYS * DAY_MS));
    await db.execute(sql`delete from tenant_usage where day < ${oldest}::date`);
    await db.execute(sql`delete from usage_total where day < ${oldest}::date`);
    const measured: Measured = { at: now.toISOString() };
    await setSetting(db, MEASURED_KEY, measured);
  });
}

export function measureHandler(db: Db): JobHandler {
  return {
    kind: MEASURE_JOB,
    // It reads every table once: in the lane where the least waits (an import).
    lane: "import",
    outside: "never",
    recurring: true,
    maxAttempts: 5,
    backoff: { baseMs: 60_000, capMs: 60 * 60_000 },
    async run() {
      await measureUsage(db);
      await queueMeasure(db, new Date(Date.now() + DAY_MS));
    },
  };
}
