import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { getSetting } from "../db/schema/settings.js";
import type { UsageKind } from "../db/schema/usage.js";
import { asSystem } from "../tenancy/context.js";
import { MEASURED_KEY, type Measured } from "./measure.js";
import { ALLOWANCE_KEY, type RoutingAllowance } from "./meter.js";

type Row = { slug: string; demo: boolean } & Record<UsageKind, string | null>;

// What every company used from one day to another, both included (UTC), and
// what it had stored when last measured by then. For the operator alone.
export async function usageBetween(db: Db, from: string, to: string) {
  const [companies, days] = await asSystem(async () => [
    await db.execute<Row>(sql`
      select t.slug, t.demo,
        ${sql.join(
          (["requests", "server_ms", "sent_bytes", "map_requests", "address_lookups", "emails"] as const).map(
            (k) => sql`coalesce(sum(u.amount) filter (where u.kind = ${k}), 0)::text as ${sql.identifier(k)}`,
          ),
          sql`, `,
        )},
        ${sql.join(
          (["file_bytes", "database_bytes"] as const).map(
            (k) => sql`(select m.amount::text from tenant_usage m
              where m.tenant_id = t.id and m.kind = ${k} and m.day <= ${to}::date
              order by m.day desc limit 1) as ${sql.identifier(k)}`,
          ),
          sql`, `,
        )}
      from tenant t
      left join tenant_usage u on u.tenant_id = t.id and u.day between ${from}::date and ${to}::date
      where t.deleted_at is null
      group by t.id order by t.slug`),
    await db.execute<{ day: string; requests: string }>(sql`
      select day::text as day, sum(amount)::text as requests from tenant_usage
      where kind = 'map_requests' and day between ${from}::date and ${to}::date
      group by 1 order by 1`),
  ]);
  const measured = await getSetting<Measured>(db, MEASURED_KEY);
  const kept = (n: string | null) => (n === null ? null : Number(n));
  return {
    from,
    to,
    measuredAt: measured?.at ?? null,
    databaseBytes: measured?.databaseBytes ?? null,
    routingAllowance: await getSetting<RoutingAllowance>(db, ALLOWANCE_KEY),
    mapRequestDays: days.rows.map((d) => ({ day: d.day, requests: Number(d.requests) })),
    tenants: companies.rows.map((r) => ({
      slug: r.slug,
      demo: r.demo,
      requests: Number(r.requests),
      serverMs: Number(r.server_ms),
      sentBytes: Number(r.sent_bytes),
      mapRequests: Number(r.map_requests),
      addressLookups: Number(r.address_lookups),
      emails: Number(r.emails),
      fileBytes: kept(r.file_bytes),
      databaseBytes: kept(r.database_bytes),
    })),
  };
}
