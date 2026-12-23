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
// under a trip or a load. Read from the records as they are linked now, so that
// events written before this was asked for count too; a document since unlinked,
// or an expense since deleted, no longer does. Whether the caller sees each
// event is still its own kind's to decide (src/events/policy.ts).
const RELATED = {
  trip: (id: string) => sql`
    select 'check_call' as kind, ${checkCall.id}::text as id from ${checkCall} where ${checkCall.tripId} = ${id}
    union all select 'document', ${documentLink.documentId}::text from ${documentLink}
      where ${documentLink.tripId} = ${id}
    union all select 'document', ${documentLink.documentId}::text from ${documentLink}
      join ${tripStop} on ${tripStop.id} = ${documentLink.tripStopId} where ${tripStop.tripId} = ${id}
    union all select 'expense', ${expense.id}::text from ${expense} where ${expense.tripId} = ${id}
    union all select 'scale_ticket', ${scaleTicket.id}::text from ${scaleTicket} where ${scaleTicket.tripId} = ${id}
    union all select 'compliance_record', ${complianceRecord.id}::text from ${complianceRecord}
      where ${complianceRecord.tripId} = ${id}`,
  load: (id: string) => sql`
    select 'document' as kind, ${documentLink.documentId}::text as id from ${documentLink}
      where ${documentLink.loadId} = ${id}
    union all select 'document', ${documentLink.documentId}::text from ${documentLink}
      join ${loadStop} on ${loadStop.id} = ${documentLink.loadStopId} where ${loadStop.loadId} = ${id}
    union all select 'expense', ${expense.id}::text from ${expense} where ${expense.loadId} = ${id}
    union all select 'invoice', ${invoiceLoad.invoiceId}::text from ${invoiceLoad} where ${invoiceLoad.loadId} = ${id}`,
} as const;

export type HistoryKind = keyof typeof RELATED;
export const hasRelated = (kind: string | undefined): kind is HistoryKind =>
  kind !== undefined && Object.hasOwn(RELATED, kind);

// Events of the record itself or of a related one. The ids are gathered first,
// by the entity index, so that a page of a short history never walks the
// journal in id order looking for it.
export const historyOf = (kind: HistoryKind, id: string): SQL => sql`${events.id} = any(array(
  select e.id from (select ${kind}::text as kind, ${id}::text as id union ${RELATED[kind](id)}) r
  join ${events} e on e.entity_kind = r.kind and e.entity_id = r.id))`;
