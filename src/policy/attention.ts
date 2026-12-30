import {
  ATTENTION_KINDS,
  type AttentionKind,
  type AttentionSection,
  type Candidate,
  type Facts,
  type Fix,
  type Reading,
  type Ref,
  type Urgency,
} from "../attention/kinds.js";
import { TRUCK_DEVICE_SCOPES } from "../core/auth/deviceScopes.js";
import type { SignedIn } from "../core/auth/principal.js";
import { inReach, type PlainScope, type RecordOwners, reachOf } from "../core/auth/reach.js";
import { covers, hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { hiddenTypesFor } from "./documents.js";

// Who is told what needs attention: whoever may read what an item speaks of
// and could call at least one operation that puts it right, on that subject.
// Operations the caller could not call are left out of the item, so an app can
// offer each one it is given. Scopes only, never roles.

// What an operation asks: every scope in `all`, or its :self form where the
// subject is the caller's own (own: true, on a trip).
type Need = { all: readonly PlainScope[]; own?: true };

export const FIX_NEEDS: Record<Fix, Need> = {
  "trips.create": { all: [SCOPE.tripsWrite] },
  "trips.confirmFor": { all: [SCOPE.tripsWrite] },
  "trips.update": { all: [SCOPE.tripsWrite] },
  "trips.correctPay": { all: [SCOPE.payWrite] },
  "trips.dispatch": { all: [SCOPE.tripsWrite] },
  "trips.cancel": { all: [SCOPE.tripsWrite] },
  "trips.updateStop": { all: [SCOPE.stopsWrite], own: true },
  "checkCalls.create": { all: [SCOPE.checkCallsWrite], own: true },
  "hos.hours.create": { all: [SCOPE.hosWrite], own: true },
  "loads.update": { all: [SCOPE.loadsWrite] },
  "loads.updateStop": { all: [SCOPE.loadsWrite] },
  "loads.cancel": { all: [SCOPE.loadsCancel] },
  "documents.create": { all: [SCOPE.blobsWrite] },
  "invoices.create": { all: [SCOPE.loadsInvoice] },
  "invoices.recordPayment": { all: [SCOPE.loadsInvoice] },
  "invoices.send": { all: [SCOPE.loadsInvoice] },
  "invoices.adjust": { all: [SCOPE.revenueSettlementsWrite] },
  "invoices.addCollectionNote": { all: [SCOPE.revenueSettlementsWrite] },
  "payments.create": { all: [SCOPE.revenueSettlementsWrite] },
  "carrierStatements.create": { all: [SCOPE.revenueSettlementsWrite] },
  "maintenance.create": { all: [SCOPE.maintenanceWrite] },
  "maintenance.update": { all: [SCOPE.maintenanceWrite] },
  "maintenance.complete": { all: [SCOPE.maintenanceWrite] },
  "maintenance.defects.close": { all: [SCOPE.maintenanceWrite] },
  "compliance.records.renew": { all: [SCOPE.complianceWrite] },
  "compliance.records.update": { all: [SCOPE.complianceWrite] },
  "drivers.update": { all: [SCOPE.driversWrite] },
  "trucks.update": { all: [SCOPE.assetsWrite] },
  "trailers.update": { all: [SCOPE.assetsWrite] },
  "ifta.returns.file": { all: [SCOPE.iftaWrite] },
  "devices.createPairingCode": { all: [SCOPE.devicesWrite] },
  "devices.revoke": { all: [SCOPE.devicesWrite] },
  "expenses.review": { all: [SCOPE.expensesReview] },
  "settlements.approve": { all: [SCOPE.driverSettlementsWrite] },
  "settlements.pay": { all: [SCOPE.driverSettlementsWrite] },
  "bonusAwards.decide": { all: [SCOPE.driverSettlementsWrite] },
  "bonusAwards.keep": { all: [SCOPE.driverSettlementsWrite] },
  "bonusAwards.undo": { all: [SCOPE.driverSettlementsWrite] },
  "accounting.createBillPayment": { all: [SCOPE.accountingWrite] },
  "accounting.matchBankLines": { all: [SCOPE.accountingWrite] },
  "facilityTips.update": { all: [SCOPE.facilitiesWrite] },
};

const READS: Record<Reading, PlainScope> = {
  trip: SCOPE.tripsRead,
  stops: SCOPE.stopsRead,
  hours: SCOPE.hosRead,
  positions: SCOPE.positionsRead,
  load: SCOPE.loadsRead,
  rates: SCOPE.ratesRead,
  receivables: SCOPE.revenueSettlementsRead,
  maintenance: SCOPE.maintenanceRead,
  compliance: SCOPE.complianceRead,
  [DRIVER_KIND]: SCOPE.driversRead,
  asset: SCOPE.assetsRead,
  ifta: SCOPE.iftaRead,
  device: SCOPE.devicesRead,
  expense: SCOPE.expensesRead,
  driver_pay: SCOPE.driverSettlementsRead,
  books: SCOPE.accountingRead,
  facility: SCOPE.facilitiesRead,
};

// Setting a load's revenue lines needs rates:write beside the route's scope.
const ALSO: Partial<Record<AttentionKind, Partial<Record<Fix, Scope>>>> = {
  load_rate_missing: { "loads.update": SCOPE.ratesWrite },
};

const NOBODYS: RecordOwners = { driverProfileIds: [], truckId: null };

const mayFix = (p: SignedIn, c: Candidate, fix: Fix) => {
  const need = FIX_NEEDS[fix];
  // Pairing a tablet needs everything a tablet may ever do (./devices.ts).
  if (fix === "devices.createPairingCode" && !TRUCK_DEVICE_SCOPES.every((s) => covers(p.scopes, s)))
    return false;
  const also = ALSO[c.kind]?.[fix];
  if (also && !hasScope(p.scopes, also)) return false;
  return need.all.every((scope) =>
    need.own && !c.officeOnly?.includes(fix)
      ? inReach(reachOf(p, scope), c.owners ?? NOBODYS)
      : hasScope(p.scopes, scope),
  );
};

const mayRead = (p: SignedIn, c: Candidate, reading: Reading) =>
  inReach(reachOf(p, READS[reading]), c.owners ?? NOBODYS);

export type AttentionItem = {
  key: string;
  kind: AttentionKind;
  section: AttentionSection;
  urgency: Urgency;
  dueAt: string | null;
  subject: Ref;
  related: Ref[];
  facts: Facts;
  operations: Fix[];
};

// Facts beyond an item's own reads, shown only with the scope named.
const GATED: Array<{ scopes: Scope[]; fields: Array<keyof Facts> }> = [
  { scopes: [SCOPE.ratesRead], fields: ["amount", "balance", "amountPaid"] },
  { scopes: [SCOPE.revenueSettlementsRead], fields: ["promisedOn", "followUpOn"] },
  // When a truck or phone last reported, a check call was made or hours entered.
  {
    scopes: [SCOPE.positionsRead, SCOPE.checkCallsRead, SCOPE.hosRead],
    fields: ["lastReportAt", "minutesSilent"],
  },
  {
    scopes: [SCOPE.devicesRead],
    fields: ["tabletSeenAt", "tabletOnPower", "tabletBatteryPercent", "tabletUnsent"],
  },
];

// The item as this caller sees it, or what stands in for it, or null when it is
// not theirs to act on.
export function presentAttention(p: SignedIn, c: Candidate): AttentionItem | null {
  const operations = c.reads.every((r) => mayRead(p, c, r)) ? c.fixes.filter((f) => mayFix(p, c, f)) : [];
  if (!operations.length) return c.otherwise ? presentAttention(p, c.otherwise) : null;
  const hidden = new Set(
    GATED.filter((g) => !g.scopes.every((s) => hasScope(p.scopes, s))).flatMap((g) => g.fields),
  );
  let facts = c.facts;
  if (facts.missingDocuments) {
    // Papers that show money are not spoken of to someone who may not see or file them.
    const secret = hiddenTypesFor(p) as readonly string[];
    const missingDocuments = facts.missingDocuments.filter((type) => !secret.includes(type));
    if (!missingDocuments.length) return null;
    facts = { ...facts, missingDocuments };
  }
  return {
    key: c.key,
    kind: c.kind,
    section: ATTENTION_KINDS[c.kind],
    urgency: c.urgency,
    // A silent trip's follows from when it last reported.
    dueAt: (hidden.has("lastReportAt") && c.facts.lastReportAt ? null : c.dueAt)?.toISOString() ?? null,
    subject: c.subject,
    related: c.related,
    facts: Object.fromEntries(
      Object.entries(facts).filter(([name]) => !hidden.has(name as keyof Facts)),
    ) as Facts,
    operations,
  };
}

// A section is offered to a caller who could be given an item of it at all.
const touches = (p: SignedIn, scope: PlainScope) => reachOf(p, scope).kind !== "none";
const SECTION_READS: Record<AttentionSection, readonly PlainScope[]> = {
  trips: [SCOPE.tripsRead],
  loads: [SCOPE.loadsRead],
  billing: [SCOPE.loadsRead],
  maintenance: [SCOPE.maintenanceRead],
  compliance: [SCOPE.complianceRead, SCOPE.driversRead, SCOPE.assetsRead],
  expenses: [SCOPE.expensesRead],
  driver_pay: [SCOPE.driverSettlementsRead],
  fuel_tax: [SCOPE.iftaRead],
  accounting: [SCOPE.accountingRead],
  equipment: [SCOPE.assetsRead],
  facilities: [SCOPE.facilitiesRead],
};
const SECTION_FIXES: Record<AttentionSection, readonly PlainScope[]> = {
  trips: [
    SCOPE.tripsWrite,
    SCOPE.payWrite,
    SCOPE.stopsWrite,
    SCOPE.checkCallsWrite,
    SCOPE.hosWrite,
    SCOPE.loadsWrite,
    SCOPE.devicesWrite,
  ],
  loads: [SCOPE.tripsWrite, SCOPE.loadsWrite, SCOPE.loadsCancel, SCOPE.blobsWrite],
  billing: [SCOPE.loadsInvoice, SCOPE.revenueSettlementsWrite],
  maintenance: [SCOPE.maintenanceWrite],
  compliance: [SCOPE.complianceWrite, SCOPE.driversWrite, SCOPE.assetsWrite],
  expenses: [SCOPE.expensesReview],
  driver_pay: [SCOPE.driverSettlementsWrite],
  fuel_tax: [SCOPE.iftaWrite],
  accounting: [SCOPE.accountingWrite],
  equipment: [SCOPE.assetsWrite],
  facilities: [SCOPE.facilitiesWrite],
};
// Only trips have an own form: a :self scope elsewhere opens nothing here.
export const mayHaveSection = (p: SignedIn, section: AttentionSection) => {
  const has = (scope: PlainScope) => (section === "trips" ? touches(p, scope) : hasScope(p.scopes, scope));
  return SECTION_READS[section].some(has) && SECTION_FIXES[section].some(has);
};
export const mayPlanHours = (p: SignedIn) => touches(p, SCOPE.hosRead);
export const tripsInReach = (p: SignedIn) => reachOf(p, SCOPE.tripsRead);
