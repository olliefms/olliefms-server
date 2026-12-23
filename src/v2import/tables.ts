import type { PgTable } from "drizzle-orm/pg-core";
import * as s from "../db/schema/index.js";

// The v3 tables an import writes, each after the ones it refers to. Deleting
// goes the other way. blob is apart: its key is the file's hash.
export const IMPORTED = {
  facility: s.facility,
  terminal: s.terminal,
  customer: s.customer,
  driver: s.driver,
  truck: s.truck,
  trailer: s.trailer,
  truck_seat: s.truckSeat,
  trailer_hitch: s.trailerHitch,
  invoice: s.invoice,
  load: s.load,
  load_stop: s.loadStop,
  load_rate_item: s.loadRateItem,
  load_booked_rate_item: s.loadBookedRateItem,
  invoice_line: s.invoiceLine,
  payment: s.payment,
  payment_application: s.paymentApplication,
  trip: s.trip,
  trip_stop: s.tripStop,
  maintenance_record: s.maintenanceRecord,
  expense: s.expense,
  settlement: s.settlement,
  settlement_line: s.settlementLine,
  document: s.document,
  document_page: s.documentPage,
  document_link: s.documentLink,
} as const satisfies Record<string, PgTable>;
export type ImportedTable = keyof typeof IMPORTED;

// Rows without an id of their own, written with their parent and deleted by its cascade
// (invoice_load has none and is deleted by hand).
export const KEYLESS = {
  invoice_load: s.invoiceLoad,
  trip_trailer: s.tripTrailer,
  trip_pay_snapshot: s.tripPaySnapshot,
} as const satisfies Record<string, PgTable>;
export type KeylessTable = keyof typeof KEYLESS;

export type Rows = { [K in ImportedTable]: Array<(typeof IMPORTED)[K]["$inferInsert"] & { id: string }> } & {
  [K in KeylessTable]: Array<(typeof KEYLESS)[K]["$inferInsert"]>;
};

export const emptyRows = (): Rows =>
  Object.fromEntries(
    [...Object.keys(IMPORTED), ...Object.keys(KEYLESS)].map((k) => [k, []]),
  ) as unknown as Rows;
