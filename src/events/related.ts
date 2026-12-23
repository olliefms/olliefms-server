import { type SQL, sql } from "drizzle-orm";
import {
  checkCall,
  complianceRecord,
  documentLink,
  events,
  expense,
  invoiceLoad,
  loadStop,
  scaleTicket,
  tripStop,
} from "../db/schema/index.js";

// The records whose events belong in another record's history: what was filed
// under a trip or a load, and the papers filed under those. Read from the
// records as they are linked now, so that events written before this was asked
// for count too; a document since unlinked, or an expense since deleted, no
// longer does. Whether the caller sees each event is still its own kind's to
// decide (src/events/policy.ts).
const papers = (by: SQL) =>
  sql`select 'document' as kind, ${documentLink.documentId}::text as id from ${documentLink} ${by}`;

const RELATED = {
  trip: (id: string) => [
    sql`select 'check_call', ${checkCall.id}::text from ${checkCall} where ${checkCall.tripId} = ${id}`,
    sql`select 'expense', ${expense.id}::text from ${expense} where ${expense.tripId} = ${id}`,
    sql`select 'scale_ticket', ${scaleTicket.id}::text from ${scaleTicket} where ${scaleTicket.tripId} = ${id}`,
    sql`select 'compliance_record', ${complianceRecord.id}::text from ${complianceRecord}
      where ${complianceRecord.tripId} = ${id}`,
    papers(sql`where ${documentLink.tripId} = ${id}`),
    papers(
      sql`join ${tripStop} on ${tripStop.id} = ${documentLink.tripStopId} where ${tripStop.tripId} = ${id}`,
    ),
    papers(sql`join ${expense} on ${expense.id} = ${documentLink.expenseId} where ${expense.tripId} = ${id}`),
    papers(sql`join ${scaleTicket} on ${scaleTicket.id} = ${documentLink.scaleTicketId}
      where ${scaleTicket.tripId} = ${id}`),
    papers(sql`join ${complianceRecord} on ${complianceRecord.id} = ${documentLink.complianceRecordId}
      where ${complianceRecord.tripId} = ${id}`),
  ],
  // A document reaches a load by the links an invoice counts it by
  // (src/documents/evidence.ts): a paper of a whole trip only when that trip
  // carries no other load. Unlike there, archived papers, skipped stops,
  // cancelled trips and voided tickets are in: they are part of what happened.
  load: (id: string) => {
    const onlyThis = sql`(select ts.trip_id from ${tripStop} ts join ${loadStop} ls on ls.id = ts.load_stop_id
      where ts.trip_id in (select a.trip_id from ${tripStop} a join ${loadStop} b on b.id = a.load_stop_id
        where b.load_id = ${id})
      group by ts.trip_id having count(distinct ls.load_id) = 1)`;
    return [
      sql`select 'expense', ${expense.id}::text from ${expense} where ${expense.loadId} = ${id}`,
      sql`select 'invoice', ${invoiceLoad.invoiceId}::text from ${invoiceLoad} where ${invoiceLoad.loadId} = ${id}`,
      papers(sql`where ${documentLink.loadId} = ${id}`),
      papers(
        sql`join ${loadStop} on ${loadStop.id} = ${documentLink.loadStopId} where ${loadStop.loadId} = ${id}`,
      ),
      papers(sql`join ${tripStop} on ${tripStop.id} = ${documentLink.tripStopId}
        join ${loadStop} on ${loadStop.id} = ${tripStop.loadStopId} where ${loadStop.loadId} = ${id}`),
      papers(sql`where ${documentLink.tripId} in ${onlyThis}`),
      papers(sql`join ${scaleTicket} on ${scaleTicket.id} = ${documentLink.scaleTicketId}
        where ${scaleTicket.tripId} in ${onlyThis}`),
      papers(
        sql`join ${expense} on ${expense.id} = ${documentLink.expenseId} where ${expense.loadId} = ${id}`,
      ),
    ];
  },
} as const;

export type HistoryKind = keyof typeof RELATED;
export const hasRelated = (kind: string | undefined): kind is HistoryKind =>
  kind !== undefined && Object.hasOwn(RELATED, kind);

// Events of the record itself or of a related one. The ids are gathered first,
// by the entity index, so that a page of a short history never walks the
// journal in id order looking for it.
export const historyOf = (kind: HistoryKind, id: string): SQL => sql`${events.id} = any(array(
  select e.id from (select ${kind}::text as kind, ${id}::text as id union ${sql.join(RELATED[kind](id), sql` union `)}) r
  join ${events} e on e.entity_kind = r.kind and e.entity_id = r.id))`;
