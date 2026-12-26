import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { getSetting } from "../db/schema/settings.js";
import type { CountedUsage, UsageKind } from "../db/schema/usage.js";
import { asSystem } from "../tenancy/context.js";
import { ALLOWANCE_KEY, type RoutingAllowance } from "./meter.js";

type Row = { slug: string; demo: boolean } & Record<UsageKind, string | null>;

// What every company used from one day to another, both included (UTC), and
// what it had stored when last measured by then. For the operator alone.
export async function usageBetween(db: Db, from: string, to: string) {
  const [companies, days, gone, whole] = await asSystem(async () => [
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
      select day::text as day, sum(amount)::text as requests
      from (select day, kind, amount from tenant_usage union all select day, kind, amount from usage_total) u
      where kind = 'map_requests' and day between ${from}::date and ${to}::date
      group by 1 order by 1`),
    await db.execute<{ kind: CountedUsage; amount: string }>(sql`
      select kind, sum(amount)::text as amount from usage_total
      where kind <> 'database_bytes' and day between ${from}::date and ${to}::date
      group by 1`),
    await db.execute<{ day: string; bytes: string }>(sql`
      select day::text as day, amount::text as bytes from usage_total
      where kind = 'database_bytes' and day <= ${to}::date
      order by day desc limit 1`),
  ]);
  const said = await getSetting<RoutingAllowance>(db, ALLOWANCE_KEY);
  const left = (kind: CountedUsage) => Number(gone.rows.find((r) => r.kind === kind)?.amount ?? 0);
  const kept = (n: string | null) => (n === null ? null : Number(n));
  return {
    from,
    to,
    measuredOn: whole.rows[0]?.day ?? null,
    databaseBytes: kept(whole.rows[0]?.bytes ?? null),
    // Once it has begun anew, what was left says nothing.
    routingAllowance: said && Date.parse(said.resetsAt) > Date.now() ? said : null,
    mapRequestDays: days.rows.map((d) => ({ day: d.day, requests: Number(d.requests) })),
    deletedTenants: {
      requests: left("requests"),
      serverMs: left("server_ms"),
      sentBytes: left("sent_bytes"),
      mapRequests: left("map_requests"),
      addressLookups: left("address_lookups"),
      emails: left("emails"),
    },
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
