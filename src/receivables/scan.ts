import { sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  customer,
  getTenantSetting,
  invoice,
  invoiceCollectionNote,
  setTenantSetting,
} from "../db/schema/index.js";
import { fleetToday } from "../fleet/common.js";
import { raiseFromJob } from "../notifications/raise.js";
import { COLLECTION_NOTE_KIND } from "./store.js";

// The daily collections notice (RC11), riding the hourly compliance scan
// once a local day from the scan's hour: receivables.follow_up for each
// invoice still owed whose latest collection note's follow-up day has come,
// or whose promised day has passed with money still owed. Each is raised
// once per note and reason (the dedupe key), so a new note sets a new one.

const SCAN_KEY = "receivables_scan";

export async function scanReceivables(db: Db, now = new Date(), fromHour = 6): Promise<number> {
  const today = await fleetToday(db, now);
  const zoneHour = await db.execute(sql`
    select extract(hour from (${now.toISOString()}::timestamptz at time zone coalesce(
      (select timezone from terminal where is_default limit 1), 'UTC')))::int as h`);
  const hour = Number((zoneHour.rows[0] as { h?: number } | undefined)?.h ?? 0);
  if (hour < fromHour) return 0;
  if ((await getTenantSetting<string>(db, SCAN_KEY)) === today) return 0;
  const res = await db.execute(sql`
    select distinct on (n.invoice_id)
      n.id as note_id, n.invoice_id, n.note, n.follow_up_on::text as follow_up_on,
      n.promised_on::text as promised_on, i.invoice_number, i.balance::text as balance,
      i.due_on::text as due_on, c.name as customer_name
    from ${invoiceCollectionNote} n
      join ${invoice} i on i.id = n.invoice_id
      join ${customer} c on c.id = i.customer_id
    where i.voided_at is null and i.balance > 0
    order by n.invoice_id, n.created_at desc, n.id desc`);
  let raised = 0;
  for (const r of res.rows as Array<Record<string, string | null>>) {
    const reason =
      r.promised_on && r.promised_on < today
        ? "promise_broken"
        : r.follow_up_on && r.follow_up_on <= today
          ? "follow_up"
          : null;
    if (!reason) continue;
    await raiseFromJob(db, {
      type: "receivables.follow_up",
      entity: { kind: COLLECTION_NOTE_KIND, id: String(r.note_id) },
      data: {
        reason,
        invoiceId: r.invoice_id,
        invoiceNumber: r.invoice_number,
        customerName: r.customer_name,
        balance: Number(r.balance),
        dueOn: r.due_on,
        promisedOn: r.promised_on,
        note: (r.note ?? "").slice(0, 120),
      },
      target: { kind: "holders" },
      key: `receivables.follow_up:${r.note_id}:${reason}`,
    });
    raised++;
  }
  await setTenantSetting(db, SCAN_KEY, today);
  return raised;
}
