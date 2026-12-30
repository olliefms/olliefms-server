import type { RecordOwners } from "../core/auth/reach.js";
import type { Feature, FeaturesOff } from "../features/catalog.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import type { ToConfirm } from "../trips/planChanges.js";

// What needs somebody's attention (docs/STATE_MACHINES.md section 51): the
// words the list is made of. Nothing here or in ./store.ts is stored: every
// item is worked out from the records when asked, so an item goes when its
// cause does. Who sees one is src/policy/attention.ts's to say.

export const ATTENTION_SECTIONS = [
  "trips",
  "loads",
  "billing",
  "maintenance",
  "compliance",
  "expenses",
  "driver_pay",
  "fuel_tax",
  "accounting",
  "equipment",
  "facilities",
] as const;
export type AttentionSection = (typeof ATTENTION_SECTIONS)[number];

// In this order in the list.
export const URGENCIES = ["now", "today", "soon"] as const;
export type Urgency = (typeof URGENCIES)[number];

export const ATTENTION_KINDS = {
  trip_late: "trips",
  trip_hours_short: "trips",
  trip_silent: "trips",
  trip_unassigned: "trips",
  trip_held: "trips",
  trip_unconfirmed: "trips",
  trip_miles_missing: "trips",
  trip_dispatch_due: "trips",
  tablet_silent: "trips",
  load_uncovered: "loads",
  load_papers_missing: "loads",
  load_rate_missing: "loads",
  load_ready_to_invoice: "billing",
  invoice_overdue: "billing",
  invoice_short_paid: "billing",
  load_not_on_statement: "billing",
  maintenance_overdue: "maintenance",
  maintenance_due_soon: "maintenance",
  defect_open: "maintenance",
  compliance_expired: "compliance",
  compliance_expiring: "compliance",
  ifta_return_due: "fuel_tax",
  invoice_unsent: "billing",
  expense_to_review: "expenses",
  settlement_to_approve: "driver_pay",
  settlement_to_pay: "driver_pay",
  bonus_to_review: "driver_pay",
  bill_due: "accounting",
  bank_lines_to_match: "accounting",
  trailer_to_check: "equipment",
  tip_to_review: "facilities",
} as const satisfies Record<string, AttentionSection>;
// Kinds of a feature the company can switch off (src/features/catalog.ts). The
// papers of a compliance record are left out where they are read.
export const KIND_FEATURES: Partial<Record<AttentionKind, Feature>> = {
  trip_hours_short: "hours_of_service",
  load_ready_to_invoice: "invoicing",
  invoice_overdue: "invoicing",
  invoice_short_paid: "receivables",
  load_not_on_statement: "carrier_statements",
  maintenance_overdue: "maintenance",
  maintenance_due_soon: "maintenance",
  defect_open: "maintenance",
  ifta_return_due: "ifta",
  expense_to_review: "expenses",
  invoice_unsent: "invoicing",
  settlement_to_approve: "driver_pay",
  settlement_to_pay: "driver_pay",
  bonus_to_review: "driver_pay",
  bill_due: "accounting",
  bank_lines_to_match: "accounting",
  tip_to_review: "driver_tips",
};
export const kindOn = (kind: AttentionKind, off: FeaturesOff) => {
  const feature = KIND_FEATURES[kind];
  return feature === undefined || !off.has(feature);
};
// A section with nothing left to list is not offered.
export const sectionOn = (section: AttentionSection, off: FeaturesOff) =>
  ATTENTION_KIND_NAMES.some((kind) => ATTENTION_KINDS[kind] === section && kindOn(kind, off));

export type AttentionKind = keyof typeof ATTENTION_KINDS;
export const ATTENTION_KIND_NAMES = Object.keys(ATTENTION_KINDS) as [AttentionKind, ...AttentionKind[]];

export const SUBJECT_TYPES = [
  "trip",
  "load",
  "invoice",
  "truck",
  "trailer",
  DRIVER_KIND,
  "customer",
  "maintenance_defect",
  "compliance_record",
  "ifta_return",
  "device",
  "expense",
  "settlement",
  "bonus_program",
  "bill",
  "bank_account",
  "facility_tip",
] as const;
export type SubjectType = (typeof SUBJECT_TYPES)[number];
export type Ref = { type: SubjectType; id: string; label: string };

// How a trip is known to be late: the appointment has passed with no arrival;
// the ETA is past it; or a plan from the driver's hours gets there too late.
export const LATE_BASES = ["passed", "eta", "plan", "best_case"] as const;
export const MILES = ["loaded", "deadhead"] as const;
export const COMPLIANCE_ITEMS = [
  "license",
  "medical_card",
  "annual_inspection",
  "registration",
  "record",
] as const;

// What the wording needs, by kind. Times are local to the stop, with offset.
export type Facts = {
  stopId?: string;
  loadStopId?: string | null;
  stopName?: string;
  stopType?: string;
  appointmentStart?: string | null;
  appointmentEnd?: string | null;
  eta?: string | null;
  opensAt?: string | null;
  basis?: (typeof LATE_BASES)[number];
  minutesLate?: number;
  rest?: "break" | "split_rest" | "rest" | "recap" | "restart";
  splitHelps?: boolean;
  hoursEstimated?: boolean;
  lastReportAt?: string;
  minutesSilent?: number;
  // The truck's tablet as it last was.
  tabletSeenAt?: string | null;
  tabletOnPower?: boolean | null;
  tabletBatteryPercent?: number | null;
  tabletUnsent?: number | null;
  missing?: Array<"truck" | typeof DRIVER_KIND>;
  minutesHeld?: number;
  minutesOver?: number;
  toConfirm?: ToConfirm;
  minutesWaiting?: number;
  missingMiles?: Array<(typeof MILES)[number]>;
  missingDocuments?: string[];
  deliveredAt?: string;
  amount?: number;
  balance?: number;
  amountPaid?: number;
  dueOn?: string | null;
  daysLeft?: number | null;
  promisedOn?: string | null;
  followUpOn?: string | null;
  serviceId?: string;
  serviceName?: string;
  milesLeft?: number | null;
  engineHoursLeft?: number | null;
  maintenanceId?: string | null;
  category?: string;
  description?: string;
  unsafe?: boolean;
  item?: (typeof COMPLIANCE_ITEMS)[number];
  recordKind?: string;
  recordType?: string;
  recordName?: string | null;
  quarter?: string;
  vendor?: string | null;
  cost?: number;
  incurredOn?: string;
  periodStart?: string;
  periodEnd?: string;
  lines?: number;
  topic?: string;
  review?: "to_review" | "waiting" | "changed";
  awardId?: string;
};

// What a caller must be able to read to be told of an item.
export type Reading =
  | "trip"
  | "stops"
  | "hours"
  | "positions"
  | "load"
  | "rates"
  | "receivables"
  | "maintenance"
  | "compliance"
  | typeof DRIVER_KIND
  | "asset"
  | "ifta"
  | "device"
  | "expense"
  | "driver_pay"
  | "books"
  | "facility";

// The operations that put items right, by operation id. What each asks of its
// caller is in src/policy/attention.ts, held to the routes by a test.
export const FIXES = [
  "trips.update",
  "trips.correctPay",
  "trips.dispatch",
  "trips.cancel",
  "trips.updateStop",
  "trips.create",
  "trips.confirmFor",
  "checkCalls.create",
  "hos.hours.create",
  "loads.update",
  "loads.updateStop",
  "loads.cancel",
  "documents.create",
  "invoices.create",
  "invoices.recordPayment",
  "invoices.send",
  "invoices.adjust",
  "invoices.addCollectionNote",
  "payments.create",
  "carrierStatements.create",
  "maintenance.create",
  "maintenance.update",
  "maintenance.complete",
  "maintenance.defects.close",
  "compliance.records.renew",
  "compliance.records.update",
  "drivers.update",
  "trucks.update",
  "trailers.update",
  "ifta.returns.file",
  "devices.createPairingCode",
  "devices.revoke",
  "expenses.review",
  "settlements.approve",
  "settlements.pay",
  "bonusAwards.decide",
  "bonusAwards.keep",
  "bonusAwards.undo",
  "accounting.createBillPayment",
  "accounting.matchBankLines",
  "facilityTips.update",
] as const;
export type Fix = (typeof FIXES)[number];

// The feature each of these is a write to; test/unit/features.test.ts holds them to the routes.
export const FIX_FEATURES: Partial<Record<Fix, Feature>> = {
  "hos.hours.create": "hours_of_service",
  "invoices.create": "invoicing",
  "invoices.recordPayment": "invoicing",
  "invoices.send": "invoicing",
  "invoices.adjust": "receivables",
  "invoices.addCollectionNote": "receivables",
  "payments.create": "receivables",
  "carrierStatements.create": "carrier_statements",
  "maintenance.create": "maintenance",
  "maintenance.update": "maintenance",
  "maintenance.complete": "maintenance",
  "maintenance.defects.close": "maintenance",
  "compliance.records.renew": "compliance",
  "compliance.records.update": "compliance",
  "ifta.returns.file": "ifta",
  "expenses.review": "expenses",
  "settlements.approve": "driver_pay",
  "settlements.pay": "driver_pay",
  "bonusAwards.decide": "driver_pay",
  "bonusAwards.keep": "driver_pay",
  "accounting.createBillPayment": "accounting",
  "accounting.matchBankLines": "accounting",
  "facilityTips.update": "driver_tips",
};

// An item before anybody is asked about: everything known, for the policy to
// cut down to what this caller may see and do.
export type Candidate = {
  kind: AttentionKind;
  // The same while the problem lasts, though its kind (due soon, then overdue)
  // and urgency change.
  key: string;
  urgency: Urgency;
  // When it became, or becomes, a problem; null: not by a time (miles).
  dueAt: Date | null;
  subject: Ref;
  related: Ref[];
  // Whose trip it is, for :self reach; left out where there is no own form.
  owners?: RecordOwners;
  facts: Facts;
  reads: Reading[];
  fixes: Fix[];
  // Of those, the ones that put it right only in the hands of someone with the
  // plain scope: not for whoever holds the :self form.
  officeOnly?: Fix[];
  // The key of an item that says the same and more: whoever is given that one
  // is not given this.
  unless?: string;
  // Not for whoever is given another item of the same trip that says how it
  // goes. That a driver has not confirmed a change says nothing of that.
  alone?: true;
  // Given in its place to a caller who may not be given this one.
  otherwise?: Candidate;
};
