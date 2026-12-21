import { and, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  customer,
  factor,
  factoringSchedule,
  factoringScheduleInvoice,
  getTenantSetting,
  invoice,
  setTenantSetting,
} from "../db/schema/index.js";
import { fleetToday } from "../fleet/common.js";
import { enqueue } from "../jobs/queue.js";
import { raiseFromJob } from "../notifications/raise.js";
import { REPORT_JOB, SCHEDULE_KIND } from "./store.js";

// The daily recourse notice (FC6), riding the hourly compliance scan once a
// local day, like the collections notice: factoring.recourse_due for each
// funded invoice of a recourse factor, still assigned to it and still owed,
// 15 days before the factor may charge it back (soon) and once that day has
// come (past). Each is raised once per invoice, day and stage.

const SCAN_KEY = "factoring_scan";
export const RECOURSE_WARNING_DAYS = 15;

export async function scanFactoring(db: Db, now = new Date(), fromHour = 6): Promise<number> {
  const today = await fleetToday(db, now);
  const zoneHour = await db.execute(sql`
    select extract(hour from (${now.toISOString()}::timestamptz at time zone coalesce(
      (select timezone from terminal where is_default limit 1), 'UTC')))::int as h`);
  const hour = Number((zoneHour.rows[0] as { h?: number } | undefined)?.h ?? 0);
  if (hour < fromHour) return 0;
  if ((await getTenantSetting<string>(db, SCAN_KEY)) === today) return 0;
  const res = await db.execute(sql`
    select i.id as invoice_id, i.invoice_number, i.balance::text as balance, c.name as customer_name,
      f.id as factor_id, f.name as factor_name, s.id as schedule_id,
      (s.funded_on + f.recourse_days)::text as recourse_on
    from ${factoringScheduleInvoice} si
      join ${factoringSchedule} s on s.id = si.schedule_id
      join ${invoice} i on i.id = si.invoice_id
      join ${factor} f on f.id = s.factor_id
      join ${customer} c on c.id = i.customer_id
    where si.rejected_at is null and s.funded_on is not null and f.recourse_days is not null
      and i.factor_id = f.id and i.voided_at is null and i.balance > 0
      and s.funded_on + f.recourse_days - ${RECOURSE_WARNING_DAYS}::int <= ${today}::date`);
  let raised = 0;
  for (const r of res.rows as Array<Record<string, string>>) {
    const stage = (r.recourse_on ?? "") <= today ? "past" : "soon";
    await raiseFromJob(db, {
      type: "factoring.recourse_due",
      entity: { kind: SCHEDULE_KIND, id: String(r.schedule_id) },
      data: {
        stage,
        invoiceId: r.invoice_id,
        invoiceNumber: r.invoice_number,
        customerName: r.customer_name,
        factorName: r.factor_name,
        balance: Number(r.balance),
        recourseOn: r.recourse_on,
      },
      target: { kind: "holders" },
      key: `factoring.recourse_due:${r.invoice_id}:${r.recourse_on}:${stage}`,
    });
    raised++;
  }
  // And each factor connected through a module reports what it moved (FC8).
  const connected = await db
    .select({ id: factor.id })
    .from(factor)
    .where(and(isNotNull(factor.module), isNull(factor.archivedAt)));
  for (const f of connected) {
    await enqueue(db, {
      kind: REPORT_JOB,
      payload: { factorId: f.id },
      dedupeKey: `${REPORT_JOB}:${f.id}`,
      maxAttempts: 5,
    });
  }
  await setTenantSetting(db, SCAN_KEY, today);
  return raised;
}
