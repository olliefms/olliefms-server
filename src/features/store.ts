import { and, count, eq, inArray, isNotNull, isNull, notInArray } from "drizzle-orm";
import { refused } from "../cli/errors.js";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  complianceRecord,
  customerFactoring,
  expense,
  factoringSchedule,
  getTenantSetting,
  invoice,
  loadTracking,
  maintenanceDefect,
  maintenanceRecord,
  setTenantSetting,
  settlement,
} from "../db/schema/index.js";
import {
  FEATURE_NAMES,
  FEATURES,
  FEATURES_KEY,
  type Feature,
  type FeaturesOff,
  featuresOffFrom,
  neededBy,
  needsOf,
} from "./catalog.js";

// Which features the company switched off (docs/STATE_MACHINES.md section 57),
// and the only code that changes it. Read from the database each time: one row
// by its key, on writes to a feature and a few timed jobs, so a change counts
// at once on every server process.

type Reader = Pick<Db, "select">;

export const featuresOff = async (db: Reader): Promise<FeaturesOff> =>
  featuresOffFrom(await getTenantSetting(db, FEATURES_KEY));

export const featureOn = async (db: Reader, feature: Feature): Promise<boolean> =>
  !(await featuresOff(db)).has(feature);

export const featuresOn = (off: FeaturesOff): Feature[] => FEATURE_NAMES.filter((f) => !off.has(f));

// One writer at a time, so two changes that each fit do not make one that does not.
const FEATURES_LOCK = 0x6f6666656174;

export type FeaturesPatch = { readonly [F in Feature]?: boolean | undefined };

// Switches the features named, all or none, and leaves the others. One that is
// already as asked stays as it was, its time included. Nothing else is written:
// no record is changed or deleted, so switching back on finds everything.
export async function setFeatures(tx: Tx, patch: FeaturesPatch, now = new Date()): Promise<FeaturesOff> {
  await lockForTenant(tx, FEATURES_LOCK);
  const before = await featuresOff(tx);
  const next = new Map(before);
  for (const f of FEATURE_NAMES) {
    if (patch[f] === true) next.delete(f);
    else if (patch[f] === false && !next.has(f)) next.set(f, now);
  }
  for (const f of FEATURE_NAMES) {
    if (next.has(f)) continue;
    const missing = needsOf(f).filter((n) => next.has(n));
    if (missing.length) {
      throw refused(
        "feature-needed",
        `${f} needs ${missing.join(" and ")}: switch ${f} off too, or ${missing.join(" and ")} on`,
      );
    }
  }
  // An invoice to such a customer says to pay the factor. Off, nobody could see
  // or change that, so it is put right first.
  if (next.has("factoring") && !before.has("factoring")) {
    const [row] = await tx
      .select({ n: count() })
      .from(customerFactoring)
      .where(eq(customerFactoring.mode, "factored"));
    if (row?.n) {
      throw refused(
        "feature-in-use",
        `factoring: the invoices of ${row.n} customer(s) still go to a factor; set them to direct first`,
      );
    }
  }
  if (next.size !== before.size || [...next.keys()].some((f) => !before.has(f))) {
    await setTenantSetting(
      tx,
      FEATURES_KEY,
      Object.fromEntries([...next].map(([f, since]) => [f, since.toISOString()])),
    );
  }
  return next;
}

// ---- what is unfinished in each ----

// What an owner should know of before switching a feature off, or finds waiting
// in one that is off: counts, never the records. A warning and not a refusal.
export const UNFINISHED = [
  "invoices_unpaid",
  "schedules_not_funded",
  "expenses_to_review",
  "settlements_unpaid",
  "defects_open",
  "maintenance_open",
  "compliance_records",
  "loads_shared",
] as const;
export type Unfinished = { what: (typeof UNFINISHED)[number]; count: number };

async function unfinished(db: Reader): Promise<Partial<Record<Feature, Unfinished[]>>> {
  const n = async (q: PromiseLike<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);
  const some = (what: Unfinished["what"], found: number): Unfinished[] =>
    found ? [{ what, count: found }] : [];
  // One after another: in a transaction they share a connection.
  const unpaid = await n(
    db
      .select({ n: count() })
      .from(invoice)
      .where(inArray(invoice.status, ["issued", "partial"])),
  );
  const schedules = await n(
    db.select({ n: count() }).from(factoringSchedule).where(isNull(factoringSchedule.fundedAt)),
  );
  const expenses = await n(db.select({ n: count() }).from(expense).where(eq(expense.status, "submitted")));
  const statements = await n(
    db
      .select({ n: count() })
      .from(settlement)
      .where(and(isNotNull(settlement.approvedAt), isNull(settlement.paidAt))),
  );
  const defects = await n(
    db
      .select({ n: count() })
      .from(maintenanceDefect)
      .where(notInArray(maintenanceDefect.status, ["resolved"])),
  );
  const maintenance = await n(
    db
      .select({ n: count() })
      .from(maintenanceRecord)
      .where(inArray(maintenanceRecord.status, ["open", "in_progress"])),
  );
  const papers = await n(
    db.select({ n: count() }).from(complianceRecord).where(isNull(complianceRecord.archivedAt)),
  );
  const shared = await n(db.select({ n: count() }).from(loadTracking).where(eq(loadTracking.enabled, true)));
  return {
    invoicing: some("invoices_unpaid", unpaid),
    receivables: some("invoices_unpaid", unpaid),
    factoring: some("schedules_not_funded", schedules),
    expenses: some("expenses_to_review", expenses),
    driver_pay: some("settlements_unpaid", statements),
    maintenance: [...some("defects_open", defects), ...some("maintenance_open", maintenance)],
    compliance: some("compliance_records", papers),
    tracking: some("loads_shared", shared),
  };
}

export async function describeFeatures(db: Reader) {
  const off = await featuresOff(db);
  const left = await unfinished(db);
  return FEATURE_NAMES.map((name) => ({
    name,
    summary: FEATURES[name].summary,
    on: !off.has(name),
    offSince: off.get(name) ?? null,
    needs: [...needsOf(name)],
    neededBy: neededBy(name),
    unfinished: left[name] ?? [],
  }));
}
