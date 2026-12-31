import { and, asc, between, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { assertNotBilled } from "../accounting/billed.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  document,
  documentLink,
  driver,
  driverReimbursement,
  type ExpenseCategory,
  type ExpenseChargeTo,
  type ExpensePayer,
  type ExpenseStatus,
  expense,
  type FuelType,
  type FuelUnit,
  load,
  loadRateItem,
  maintenanceRecord,
  type RateItemType,
  reimbursedExpense,
  settlement,
  settlementLine,
  tollCharge,
  trailer,
  trailerHitch,
  trip,
  truck,
  truckSeat,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetToday } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { cents } from "../loads/store.js";
import { raiseNotification } from "../notifications/raise.js";
import { assertNotSettled } from "../settlements/lock.js";

// Every write to expenses (docs/STATE_MACHINES.md section 33). An expense is
// submitted, then approved (in full or in part) or rejected by a reviewer; a
// rejected one is submitted again by an edit or by resubmitExpense; any of
// them can be voided,
// and only a submitted one is deleted. What an expense means for a driver's
// pay (payEffectOf) is worked out from it, never stored. Receipts are R24
// documents linked to it. Each write locks the expense row and queues one
// event.

export const EXPENSE_KIND = "expense" as const;

export type ExpenseRow = typeof expense.$inferSelect;
export type ExpenseRecord = ExpenseRow & {
  documentIds: string[];
  // The payment outside a statement that paid it back, while it stands.
  reimbursement: PaidOutside | null;
};
export type PaidOutside = Pick<
  typeof driverReimbursement.$inferSelect,
  "id" | "paidOn" | "method" | "reference"
> & { amount: string };

// What a driver is reimbursed, or has deducted, for an expense (decision E5).
export type PayEffect = { kind: "reimburse" | "deduct"; amount: number };

export type ExpenseFields = {
  category?: ExpenseCategory | undefined;
  amount?: number | undefined;
  incurredOn?: string | undefined;
  incurredAt?: Date | null | undefined;
  vendor?: string | null | undefined;
  notes?: string | null | undefined;
  paidBy?: ExpensePayer | undefined;
  paymentRef?: string | null | undefined;
  chargeTo?: ExpenseChargeTo | undefined;
  billable?: boolean | undefined;
  driverId?: string | null | undefined;
  truckId?: string | null | undefined;
  trailerId?: string | null | undefined;
  tripId?: string | null | undefined;
  loadId?: string | null | undefined;
  // The maintenance record this pays for (MA3); its unit is the expense's.
  maintenanceId?: string | null | undefined;
  jurisdiction?: string | null | undefined;
  fuelType?: FuelType | null | undefined;
  quantity?: number | null | undefined;
  unit?: FuelUnit | null | undefined;
  unitPrice?: number | null | undefined;
  odometer?: number | null | undefined;
  externalRef?: string | null | undefined;
  documentIds?: string[] | undefined;
};

export type ExpenseInput = ExpenseFields & {
  category: ExpenseCategory;
  amount: number;
  paidBy: ExpensePayer;
};

export type ReviewInput = {
  decision: "approve" | "reject";
  approvedAmount?: number | undefined;
  note?: string | null | undefined;
  chargeTo?: ExpenseChargeTo | undefined;
  billable?: boolean | undefined;
  waiveDocuments?: { reason: string } | undefined;
};

// How the store hears what the caller may do; the routes ask the policy.
export type ExpenseWriter = {
  actor: SignedIn;
  // Writes only as this driver, on their own trips and equipment (write:self).
  ownDriverId: string | null;
  // May attach this document (it can read it).
  mayAttach: (tx: Tx, documentId: string) => Promise<boolean>;
};

export const badInput = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
export const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });
export const expenseState = (detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, "expense-state", "Conflict", detail, extra);

const money = (amount: number) => (cents(amount) / 100).toFixed(2);
const optionalNumber = (v: number | null | undefined, digits: number) =>
  v === undefined ? undefined : v === null ? null : v.toFixed(digits);

// ---- pay effects (E5) ----

// Reimburse what a driver paid and the fleet carries, up to the part
// approved. Deduct what the company paid and the driver carries, all of it
// once reviewed; and the part denied of what the company paid and the fleet
// carries. A driver's own spending on their own account changes nothing. A
// submitted or voided expense has no effect.
export function payEffectOf(
  row: Pick<ExpenseRow, "status" | "paidBy" | "chargeTo" | "amount" | "approvedAmount">,
): PayEffect | null {
  if (row.status !== "approved" && row.status !== "rejected") return null;
  const total = cents(row.amount);
  const approved = row.approvedAmount === null ? 0 : cents(row.approvedAmount);
  let amount = 0;
  let kind: PayEffect["kind"] = "deduct";
  if (row.paidBy === DRIVER_KIND && row.chargeTo === "fleet") {
    kind = "reimburse";
    amount = approved;
  } else if (row.paidBy === "company" && row.chargeTo === DRIVER_KIND) {
    amount = total;
  } else if (row.paidBy === "company" && row.chargeTo === "fleet") {
    amount = total - approved;
  }
  return amount > 0 ? { kind, amount: amount / 100 } : null;
}

// Who carries a cost when nobody says (E2): an owner-operator or
// lease-purchase driver carries their own, except lumpers and scales (load
// costs the fleet bills back); a company driver's costs, and costs with no
// driver, are the fleet's.
export async function defaultChargeTo(
  tx: Pick<Tx, "select">,
  driverId: string | null,
  category: ExpenseCategory,
): Promise<ExpenseChargeTo> {
  if (driverId === null || category === "lumper" || category === "scale") return "fleet";
  const [row] = await tx
    .select({ classification: driver.classification })
    .from(driver)
    .where(eq(driver.id, driverId));
  return row && row.classification !== "company" ? DRIVER_KIND : "fleet";
}

// ---- attribution (E6) ----

// The trip a driver was on at a moment: dispatched by then, not yet finished
// or cancelled; the latest dispatched when two overlap.
async function tripAt(tx: Pick<Tx, "select">, driverId: string, at: Date): Promise<string | null> {
  const moment = at.toISOString();
  const [row] = await tx
    .select({ id: trip.id })
    .from(trip)
    .where(
      and(
        or(eq(trip.driverId, driverId), eq(trip.coDriverId, driverId)),
        sql`${trip.dispatchedAt} <= ${moment}`,
        sql`coalesce(${trip.completedAt}, ${trip.cancelledAt}, 'infinity'::timestamptz) >= ${moment}`,
      ),
    )
    .orderBy(sql`${trip.dispatchedAt} desc`)
    .limit(1);
  return row?.id ?? null;
}

// The truck a driver was seated in at a moment.
export async function truckAt(tx: Pick<Tx, "select">, driverId: string, at: Date): Promise<string | null> {
  const moment = at.toISOString();
  const [row] = await tx
    .select({ id: truckSeat.truckId })
    .from(truckSeat)
    .where(
      and(
        eq(truckSeat.driverId, driverId),
        sql`${truckSeat.seatedAt} <= ${moment}`,
        or(isNull(truckSeat.unseatedAt), sql`${truckSeat.unseatedAt} > ${moment}`),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

// The window around a day that a driver's own truck or trailer must fall in:
// from the day before to the day after, so a late-night receipt and time
// zones do not refuse a fair claim.
const windowOf = (day: string) => {
  const d = new Date(`${day}T00:00:00Z`);
  return {
    start: new Date(d.getTime() - 86_400_000).toISOString(),
    end: new Date(d.getTime() + 2 * 86_400_000).toISOString(),
  };
};

export async function seatedNear(tx: Pick<Tx, "select">, driverId: string, truckId: string, day: string) {
  const { start, end } = windowOf(day);
  const rows = await tx
    .select({ one: sql`1` })
    .from(truckSeat)
    .where(
      and(
        eq(truckSeat.driverId, driverId),
        eq(truckSeat.truckId, truckId),
        sql`${truckSeat.seatedAt} < ${end}`,
        or(isNull(truckSeat.unseatedAt), sql`${truckSeat.unseatedAt} > ${start}`),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function pulledNear(tx: Pick<Tx, "select">, driverId: string, trailerId: string, day: string) {
  const { start, end } = windowOf(day);
  const rows = await tx
    .select({ one: sql`1` })
    .from(trailerHitch)
    .innerJoin(truckSeat, eq(truckSeat.truckId, trailerHitch.truckId))
    .where(
      and(
        eq(trailerHitch.trailerId, trailerId),
        eq(truckSeat.driverId, driverId),
        sql`${truckSeat.seatedAt} < ${end}`,
        or(isNull(truckSeat.unseatedAt), sql`${truckSeat.unseatedAt} > ${start}`),
        sql`${trailerHitch.hookedAt} < ${end}`,
        or(isNull(trailerHitch.droppedAt), sql`${trailerHitch.droppedAt} > ${start}`),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

// Each record named exists; for a driver writing their own, each is theirs.
async function checkLinks(tx: Tx, w: ExpenseWriter, row: ExpenseFields & { incurredOn: string }) {
  const exists = async (
    table: typeof driver | typeof truck | typeof trailer | typeof trip | typeof load,
    id: string,
  ) => (await tx.select({ id: table.id }).from(table).where(eq(table.id, id))).length > 0;
  const named: Array<
    [keyof ExpenseFields, typeof driver | typeof truck | typeof trailer | typeof trip | typeof load]
  > = [
    ["driverId", driver],
    ["truckId", truck],
    ["trailerId", trailer],
    ["tripId", trip],
    ["loadId", load],
  ];
  for (const [field, table] of named) {
    const id = row[field] as string | null | undefined;
    if (id && !(await exists(table, id))) throw unavailable(field, `No ${field.slice(0, -2)} ${id}`);
  }
  if (row.maintenanceId) await checkMaintenance(tx, row);
  const own = w.ownDriverId;
  if (own === null) return;
  if (row.tripId) {
    const [t] = await tx
      .select({ driverId: trip.driverId, coDriverId: trip.coDriverId })
      .from(trip)
      .where(eq(trip.id, row.tripId));
    if (!t || (t.driverId !== own && t.coDriverId !== own)) {
      throw unavailable("tripId", "Not one of your trips");
    }
  }
  if (row.truckId && !(await seatedNear(tx, own, row.truckId, row.incurredOn))) {
    throw unavailable("truckId", "You were not seated in that truck around that day");
  }
  if (row.trailerId && !(await pulledNear(tx, own, row.trailerId, row.incurredOn))) {
    throw unavailable("trailerId", "Your truck did not pull that trailer around that day");
  }
}

// A maintenance record named exists, and the expense is on its unit (MA3):
// a truck's record, the same truck; a trailer's, the same trailer.
async function checkMaintenance(tx: Tx, row: Pick<ExpenseFields, "maintenanceId" | "truckId" | "trailerId">) {
  const [m] = await tx
    .select({ truckId: maintenanceRecord.truckId, trailerId: maintenanceRecord.trailerId })
    .from(maintenanceRecord)
    .where(eq(maintenanceRecord.id, row.maintenanceId as string));
  if (!m) throw unavailable("maintenanceId", `No maintenance record ${row.maintenanceId}`);
  if (m.truckId && row.truckId !== m.truckId) {
    throw unavailable("truckId", "The expense is not on the maintenance record's truck");
  }
  if (m.trailerId && row.trailerId !== m.trailerId) {
    throw unavailable("trailerId", "The expense is not on the maintenance record's trailer");
  }
}

// A maintenance record's unit, to fill an expense's truck or trailer left out.
async function maintenanceUnit(tx: Tx, id: string) {
  const [m] = await tx
    .select({ truckId: maintenanceRecord.truckId, trailerId: maintenanceRecord.trailerId })
    .from(maintenanceRecord)
    .where(eq(maintenanceRecord.id, id));
  return m;
}

// Fuel detail goes only on fuel, and a quantity needs its unit.
function checkFuel(row: Pick<ExpenseRow, "category" | "fuelType" | "quantity" | "unit" | "unitPrice">) {
  if (row.category !== "fuel" && (row.fuelType || row.quantity || row.unit || row.unitPrice)) {
    throw badInput("fuelType", "fuelType, quantity, unit and unitPrice are for fuel only");
  }
  if ((row.quantity === null) !== (row.unit === null)) {
    throw badInput("unit", "a quantity needs its unit (gal or l), and a unit its quantity");
  }
}

// ---- documents (E7) ----

export async function liveDocumentCount(tx: Pick<Tx, "select">, expenseId: string): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(documentLink)
    .innerJoin(document, eq(document.id, documentLink.documentId))
    .where(and(eq(documentLink.expenseId, expenseId), isNull(document.archivedAt)));
  return row?.n ?? 0;
}

// The tolls an expense is made of, if any (src/tolls/).
async function tollsUnder(tx: Pick<Tx, "select">, expenseId: string): Promise<"booked" | "attached" | null> {
  const [row] = await tx
    .select({ attached: tollCharge.attached })
    .from(tollCharge)
    .where(eq(tollCharge.expenseId, expenseId))
    .limit(1);
  return row ? (row.attached ? "attached" : "booked") : null;
}
// What its tolls decide: never the amount without them, and for one made from
// them, nor whose it is.
const TOLLS_DECIDE = {
  attached: ["category", "amount", "paidBy"],
  booked: ["category", "amount", "paidBy", "incurredOn", "driverId", "truckId", "trailerId", "tripId"],
} as const;

// Replace the expense's receipts with these documents. Each must be one the
// caller can read and not archived; links other writers made to documents
// still listed stay as they are.
async function setDocuments(tx: Tx, w: ExpenseWriter, expenseId: string, ids: string[]) {
  const wanted = [...new Set(ids)];
  for (const id of wanted) {
    const [doc] = await tx
      .select({ archivedAt: document.archivedAt })
      .from(document)
      .where(eq(document.id, id));
    if (!doc || doc.archivedAt !== null || !(await w.mayAttach(tx, id))) {
      throw unavailable("documentIds", `No document ${id}`);
    }
  }
  const current = await tx
    .select({ id: documentLink.id, documentId: documentLink.documentId })
    .from(documentLink)
    .where(eq(documentLink.expenseId, expenseId));
  const gone = current.filter((l) => !wanted.includes(l.documentId)).map((l) => l.id);
  if (gone.length) await tx.delete(documentLink).where(inArray(documentLink.id, gone));
  const have = new Set(current.map((l) => l.documentId));
  const added = wanted.filter((id) => !have.has(id));
  if (added.length)
    await tx.insert(documentLink).values(added.map((documentId) => ({ documentId, expenseId })));
}

// ---- events ----

const expenseEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated" | "reviewed" | "voided" | "deleted",
  id: string,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, { type: `${EXPENSE_KIND}.${type}`, entityKind: EXPENSE_KIND, entityId: id, actor, payload });

async function lockExpense(tx: Tx, id: string): Promise<ExpenseRow | undefined> {
  const [row] = await tx.select().from(expense).where(eq(expense.id, id)).for("update");
  return row;
}

// ---- writes ----

const COLUMNS = [
  "category",
  "incurredOn",
  "incurredAt",
  "vendor",
  "notes",
  "paidBy",
  "paymentRef",
  "chargeTo",
  "billable",
  "driverId",
  "truckId",
  "trailerId",
  "tripId",
  "loadId",
  "maintenanceId",
  "jurisdiction",
  "fuelType",
  "unit",
  "odometer",
  "externalRef",
] as const;

function columnsOf(input: ExpenseFields): Partial<typeof expense.$inferInsert> {
  const out: Record<string, unknown> = {};
  for (const key of COLUMNS) if (input[key] !== undefined) out[key] = input[key];
  if (input.amount !== undefined) out.amount = money(input.amount);
  const quantity = optionalNumber(input.quantity, 3);
  if (quantity !== undefined) out.quantity = quantity;
  const unitPrice = optionalNumber(input.unitPrice, 4);
  if (unitPrice !== undefined) out.unitPrice = unitPrice;
  return out as Partial<typeof expense.$inferInsert>;
}

// The fleet's day at a moment (the company's zone).
const dayOf = (tx: Pick<Tx, "select">, at: Date) => fleetToday(tx, at);

// Record an expense. A driver writing their own is its driver; the trip and
// truck they were on fill in when left out and the moment is known
// (incurredAt, or now for an expense dated today). Who carries it defaults
// from the driver's classification (E2).
export async function createExpense(
  tx: Tx,
  w: ExpenseWriter,
  input: ExpenseInput,
  now = new Date(),
): Promise<ExpenseRecord> {
  const today = await dayOf(tx, now);
  const incurredOn = input.incurredOn ?? (input.incurredAt ? await dayOf(tx, input.incurredAt) : today);
  if (incurredOn > today) throw badInput("incurredOn", "an expense is not dated in the future");
  if (input.incurredAt && input.incurredAt.getTime() > now.getTime() + 15 * 60_000) {
    throw badInput("incurredAt", "an expense is not timed in the future");
  }
  const driverId = w.ownDriverId ?? input.driverId ?? null;
  const fields: ExpenseFields & { incurredOn: string } = { ...input, driverId, incurredOn };
  const moment = input.incurredAt ?? (incurredOn === today ? now : null);
  if (driverId && moment) {
    if (fields.tripId === undefined) fields.tripId = await tripAt(tx, driverId, moment);
    if (fields.truckId === undefined) fields.truckId = await truckAt(tx, driverId, moment);
  }
  if (fields.maintenanceId) {
    const m = await maintenanceUnit(tx, fields.maintenanceId);
    if (m?.truckId && fields.truckId === undefined) fields.truckId = m.truckId;
    if (m?.trailerId && fields.trailerId === undefined) fields.trailerId = m.trailerId;
  }
  await checkLinks(tx, w, fields);
  const chargeTo = input.chargeTo ?? (await defaultChargeTo(tx, driverId, input.category));
  const values = { ...columnsOf(fields), chargeTo };
  checkFuel({
    category: input.category,
    fuelType: input.fuelType ?? null,
    quantity: (values.quantity as string | null | undefined) ?? null,
    unit: input.unit ?? null,
    unitPrice: (values.unitPrice as string | null | undefined) ?? null,
  });
  let created: { id: string } | undefined;
  try {
    [created] = await tx
      .insert(expense)
      .values({
        ...(values as typeof expense.$inferInsert),
        category: input.category,
        amount: money(input.amount),
        incurredOn,
        paidBy: input.paidBy,
        source: "manual",
        submittedBy: w.actor.principalId,
      })
      .returning({ id: expense.id });
  } catch (err) {
    const { code, constraint } = pgErrorOf(err);
    if (code === UNIQUE_VIOLATION && constraint === "expense_external_ref_unique") {
      throw new Problem(
        409,
        "expense-external-ref-taken",
        "Conflict",
        "Another expense has this externalRef",
      );
    }
    throw err;
  }
  if (!created) throw new Error("createExpense: insert returned no row");
  if (input.documentIds?.length) await setDocuments(tx, w, created.id, input.documentIds);
  expenseEvent(tx, w.actor, "created", created.id, {
    category: input.category,
    driverId,
    tripId: fields.tripId ?? null,
    truckId: fields.truckId ?? null,
  });
  return (await findExpense(tx, created.id)) as ExpenseRecord;
}

// Changes that never send a reviewed expense back for review.
const KEEPS_REVIEW = new Set(["notes", "documentIds", "maintenanceId"]);

// A review taken away, and with it the approved part and the waiver. That it
// was reviewed stays known, so it is still never deleted.
const NO_REVIEW = {
  decision: null,
  approvedAmount: null,
  reviewedAt: null,
  reviewedBy: null,
  reviewNote: null,
  documentsWaivedReason: null,
  reviewedBefore: true,
} as const;

// What is kept when a rejected expense goes back for review: who sent it and
// what they said, and why it was rejected, so the next reviewer sees both.
const resubmission = (rejected: ExpenseRow, actor: SignedIn, note: string | null, now: Date) => ({
  resubmittedAt: now,
  resubmittedBy: actor.principalId,
  resubmitNote: note,
  rejectionNote: rejected.reviewNote,
});

// What was said about one driver's expense is not shown to another it is moved to.
const NO_RESUBMISSION = {
  resubmittedAt: null,
  resubmittedBy: null,
  resubmitNote: null,
  rejectionNote: null,
} as const;

export type UpdateOutcome = { record: ExpenseRecord; reopened: boolean };

// Change the fields named, and only those. A voided expense is not changed.
// Changing anything but notes or receipts on an approved or rejected expense
// sends it back to submitted, clearing the review: a rejected one is
// resubmitted that way, or with resubmitExpense when nothing else needs
// changing. The routes decide who may (an approved one needs expenses:review).
export async function updateExpense(
  tx: Tx,
  w: ExpenseWriter,
  id: string,
  patch: ExpenseFields,
  now = new Date(),
): Promise<UpdateOutcome | undefined> {
  const before = await lockExpense(tx, id);
  if (!before) return undefined;
  const was = await findExpense(tx, id);
  if (!was) return undefined;
  if (before.status === "voided") throw expenseState("A voided expense is not changed");
  const next = columnsOf(patch) as Record<string, unknown>;
  const changed = Object.keys(next).filter((k) => {
    const old = (before as Record<string, unknown>)[k];
    const v = next[k];
    if (old instanceof Date && v instanceof Date) return old.getTime() !== v.getTime();
    return String(old ?? null) !== String(v ?? null);
  });
  const docsChanged =
    patch.documentIds !== undefined &&
    [...new Set(patch.documentIds)].sort().join() !== [...was.documentIds].sort().join();
  if (!changed.length && !docsChanged) return { record: was, reopened: false };
  // Its notes and receipts may change on a settled expense; nothing else.
  if (changed.some((k) => k !== "notes"))
    await assertNotSettled(tx, { expenseId: id }, "This expense can't change");
  if (changed.some((k) => !KEEPS_REVIEW.has(k))) await assertNotBilled(tx, id, "This expense can't change");
  const tolls = before.category === "toll" ? await tollsUnder(tx, id) : null;
  if (tolls && changed.some((k) => (TOLLS_DECIDE[tolls] as readonly string[]).includes(k))) {
    throw expenseState(
      tolls === "booked"
        ? "This expense was made from its tolls: delete or void it, put the tolls right and book them again"
        : "This expense has tolls under it that come to its amount: take them off first",
    );
  }
  const merged = { ...before, ...next } as ExpenseRow;
  const today = await dayOf(tx, now);
  if (merged.incurredOn > today) throw badInput("incurredOn", "an expense is not dated in the future");
  checkFuel(merged);
  // The truck and trailer are judged on the day: another day judges the ones kept too.
  const judged = changed.includes("incurredOn") ? [...changed, "truckId", "trailerId"] : changed;
  await checkLinks(tx, w, {
    ...Object.fromEntries(judged.map((k) => [k, (merged as Record<string, unknown>)[k]])),
    incurredOn: merged.incurredOn,
    maintenanceId: undefined,
  } as ExpenseFields & { incurredOn: string });
  if (merged.maintenanceId && ["maintenanceId", "truckId", "trailerId"].some((k) => changed.includes(k))) {
    await checkMaintenance(tx, merged);
  }
  if ((merged.amount !== before.amount || changed.includes("amount")) && cents(merged.amount) <= 0) {
    throw badInput("amount", "must be above zero");
  }
  const reopened = before.status !== "submitted" && changed.some((k) => !KEEPS_REVIEW.has(k));
  const moved = changed.includes("driverId");
  const resubmitted = reopened && before.status === "rejected" && !moved;
  const set: Record<string, unknown> = Object.fromEntries(changed.map((k) => [k, next[k]]));
  if (reopened) {
    Object.assign(set, NO_REVIEW, resubmitted ? resubmission(before, w.actor, null, now) : {});
  }
  if (moved) Object.assign(set, NO_RESUBMISSION);
  if (Object.keys(set).length) {
    set.updatedAt = now;
    await tx.update(expense).set(set).where(eq(expense.id, id));
  }
  if (docsChanged && patch.documentIds) await setDocuments(tx, w, id, patch.documentIds);
  const record = (await findExpense(tx, id)) as ExpenseRecord;
  const names = [
    ...changed,
    ...(docsChanged ? ["documentIds"] : []),
    ...(reopened ? ["status", "review"] : []),
    ...(resubmitted || (moved && before.resubmittedAt) ? ["resubmission"] : []),
  ];
  expenseEvent(tx, w.actor, "updated", id, changePayload(EXPENSE_KIND, was, record, names));
  return { record, reopened };
}

// Send a rejected expense back for review as it stands: its notes or receipts
// were what was wrong, or the driver answers the rejection in a note. Only a
// rejected one; a submitted one already waits, and an approved one is
// reopened by a reviewer's edit.
export async function resubmitExpense(
  tx: Tx,
  actor: SignedIn,
  id: string,
  note: string | null,
  now = new Date(),
): Promise<ExpenseRecord | undefined> {
  const before = await lockExpense(tx, id);
  if (!before) return undefined;
  const was = await findExpense(tx, id);
  if (!was) return undefined;
  if (before.status !== "rejected") {
    throw expenseState(`Only a rejected expense is resubmitted; this one is ${before.status}`);
  }
  await assertNotSettled(tx, { expenseId: id }, "This expense can't be resubmitted");
  await assertNotBilled(tx, id, "This expense can't be resubmitted");
  await tx
    .update(expense)
    .set({ ...NO_REVIEW, ...resubmission(before, actor, note, now), updatedAt: now })
    .where(eq(expense.id, id));
  const record = (await findExpense(tx, id)) as ExpenseRecord;
  const names = ["status", "review", "resubmission"];
  expenseEvent(tx, actor, "updated", id, changePayload(EXPENSE_KIND, was, record, names));
  return record;
}

// Approve (all or part) or reject an expense not voided; a reviewed one can
// be reviewed again. A partial approval and a rejection need a note. A review
// that changes the driver's pay (E5) needs a live receipt linked, or a
// waiver with a reason (E7, 49 CFR 376.12). The submitter hears of it when
// someone else reviewed.
export async function reviewExpense(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: ReviewInput,
  now = new Date(),
): Promise<ExpenseRecord | undefined> {
  const before = await lockExpense(tx, id);
  if (!before) return undefined;
  const was = await findExpense(tx, id);
  if (!was) return undefined;
  if (before.status === "voided") throw expenseState("A voided expense is not reviewed");
  await assertNotSettled(tx, { expenseId: id }, "This expense can't be reviewed again");
  const total = cents(before.amount);
  const approve = input.decision === "approve";
  const approved = approve
    ? input.approvedAmount === undefined
      ? total
      : cents(input.approvedAmount)
    : null;
  if (approved !== null && (approved <= 0 || approved > total)) {
    throw badInput("approvedAmount", "must be above zero and no more than the amount; reject it instead");
  }
  const note = input.note ?? null;
  if (!approve && !note) throw badInput("note", "a rejection needs a note");
  if (approved !== null && approved < total && !note)
    throw badInput("note", "a partial approval needs a note");
  const chargeTo = input.chargeTo ?? before.chargeTo;
  const effect = payEffectOf({
    status: approve ? "approved" : "rejected",
    paidBy: before.paidBy,
    chargeTo,
    amount: before.amount,
    approvedAmount: approved === null ? null : (approved / 100).toFixed(2),
  });
  let waived: string | null = null;
  // Tolls listed plaza by plaza are the paper behind a charge for them.
  if (effect && (await liveDocumentCount(tx, id)) === 0 && !(await tollsUnder(tx, id))) {
    if (!input.waiveDocuments) {
      throw new Problem(
        409,
        "documents-missing",
        "Conflict",
        "This review changes the driver's pay: link a receipt first, or review with waiveDocuments and a reason",
        { missing: ["receipt"] },
      );
    }
    waived = input.waiveDocuments.reason;
  }
  await tx
    .update(expense)
    .set({
      decision: approve ? "approved" : "rejected",
      approvedAmount: approved === null ? null : (approved / 100).toFixed(2),
      reviewedAt: now,
      reviewedBy: actor.principalId,
      reviewNote: note,
      documentsWaivedReason: waived,
      chargeTo,
      ...(input.billable === undefined ? {} : { billable: input.billable }),
      updatedAt: now,
    })
    .where(eq(expense.id, id));
  const record = (await findExpense(tx, id)) as ExpenseRecord;
  const names = ["status", "approvedAmount", "review"];
  if (chargeTo !== before.chargeTo) names.push("chargeTo");
  if (input.billable !== undefined && input.billable !== before.billable) names.push("billable");
  expenseEvent(tx, actor, "reviewed", id, {
    ...changePayload(EXPENSE_KIND, was, record, names),
    ...(waived ? { documentsWaived: { reason: waived } } : {}),
  });
  if (before.submittedBy !== actor.principalId) {
    const disposition = dispositionOf(record);
    raiseNotification(tx, {
      type: "expense.reviewed",
      entity: { kind: EXPENSE_KIND, id },
      data: {
        expenseId: id,
        category: record.category,
        amount: Number(record.amount),
        approvedAmount: record.approvedAmount === null ? null : Number(record.approvedAmount),
        disposition,
        note,
      },
      target: { kind: "principal", principalId: before.submittedBy },
      key: `expense.reviewed:${id}:${now.getTime()}`,
    });
  }
  return record;
}

// approved, partial or rejected; null until reviewed or once voided.
export function dispositionOf(row: Pick<ExpenseRow, "status" | "amount" | "approvedAmount">) {
  if (row.status === "rejected") return "rejected" as const;
  if (row.status !== "approved" || row.approvedAmount === null) return null;
  return cents(row.approvedAmount) < cents(row.amount) ? ("partial" as const) : ("approved" as const);
}

// Void an expense, with a reason: it stays, with no pay effect. A voided one
// is left as it is.
export async function voidExpense(
  tx: Tx,
  actor: SignedIn,
  id: string,
  reason: string,
  now = new Date(),
): Promise<ExpenseRecord | undefined> {
  const before = await lockExpense(tx, id);
  if (!before) return undefined;
  const was = await findExpense(tx, id);
  if (!was) return undefined;
  if (before.status === "voided") return was;
  await assertNotSettled(tx, { expenseId: id }, "This expense can't be voided");
  await assertNotBilled(tx, id, "This expense can't be voided");
  await tx
    .update(expense)
    .set({ voidedAt: now, voidedBy: actor.principalId, voidReason: reason, updatedAt: now })
    .where(eq(expense.id, id));
  const record = (await findExpense(tx, id)) as ExpenseRecord;
  expenseEvent(tx, actor, "voided", id, { ...changePayload(EXPENSE_KIND, was, record, ["status"]), reason });
  return record;
}

// Delete a submitted expense never reviewed (its receipt links go with it; the
// documents stay). Reviewed ones are voided instead, also once submitted again. Undefined when there is none.
export async function deleteExpense(tx: Tx, actor: SignedIn, id: string): Promise<ExpenseRow | undefined> {
  const before = await lockExpense(tx, id);
  if (!before) return undefined;
  if (before.status !== "submitted") {
    throw expenseState("Only a submitted expense is deleted; void a reviewed one");
  }
  if (before.reviewedBefore) {
    throw expenseState("This expense was reviewed before; it is voided, not deleted");
  }
  await tx.delete(expense).where(eq(expense.id, id));
  expenseEvent(tx, actor, "deleted", id, { category: before.category, driverId: before.driverId });
  return before;
}

// ---- reads ----

async function withLinks(db: Pick<Tx, "select">, rows: ExpenseRow[]): Promise<ExpenseRecord[]> {
  if (!rows.length) return [];
  const links = await db
    .select({ expenseId: documentLink.expenseId, documentId: documentLink.documentId })
    .from(documentLink)
    .where(
      inArray(
        documentLink.expenseId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(documentLink.documentId));
  const paid = await db
    .select({
      expenseId: reimbursedExpense.expenseId,
      id: driverReimbursement.id,
      paidOn: driverReimbursement.paidOn,
      method: driverReimbursement.method,
      reference: driverReimbursement.reference,
      amount: reimbursedExpense.amount,
    })
    .from(reimbursedExpense)
    .innerJoin(driverReimbursement, eq(driverReimbursement.id, reimbursedExpense.reimbursementId))
    .where(
      and(
        eq(reimbursedExpense.live, true),
        inArray(
          reimbursedExpense.expenseId,
          rows.map((r) => r.id),
        ),
      ),
    );
  const paidBack = new Map(paid.map(({ expenseId, ...p }) => [expenseId, p]));
  return rows.map((r) => ({
    ...r,
    reimbursement: paidBack.get(r.id) ?? null,
    documentIds: links.filter((l) => l.expenseId === r.id).map((l) => l.documentId),
  }));
}

export async function findExpense(db: Pick<Tx, "select">, id: string): Promise<ExpenseRecord | undefined> {
  return (await findExpenses(db, [id]))[0];
}

export async function findExpenses(db: Pick<Tx, "select">, ids: string[]): Promise<ExpenseRecord[]> {
  if (!ids.length) return [];
  return withLinks(
    db,
    await db.select().from(expense).where(inArray(expense.id, ids)).orderBy(asc(expense.id)),
  );
}

// Money a driver spent for the fleet, approved and not paid back yet: on no
// approved statement, and by no payment outside one.
const owedToDriver = and(
  eq(expense.status, "approved"),
  eq(expense.paidBy, DRIVER_KIND),
  eq(expense.chargeTo, "fleet"),
  isNotNull(expense.driverId),
  sql`not exists (select 1 from ${reimbursedExpense} r where r.expense_id = ${expense}.id and r.live)`,
  sql`not exists (select 1 from ${settlementLine} l join ${settlement} s on s.id = l.settlement_id
    where l.expense_id = ${expense}.id and s.approved_at is not null)`,
);

export type ExpenseQuery = Paging & {
  after?: string | undefined;
  // Only this driver's (a :self reader), or none.
  ownDriverId?: string | "none" | undefined;
  status?: ExpenseStatus | undefined;
  category?: ExpenseCategory | undefined;
  driverId?: string | undefined;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  tripId?: string | undefined;
  loadId?: string | undefined;
  maintenanceId?: string | undefined;
  paidBy?: ExpensePayer | undefined;
  chargeTo?: ExpenseChargeTo | undefined;
  billable?: boolean | undefined;
  owedToDriver?: boolean | undefined;
  from?: string | undefined;
  to?: string | undefined;
};

// Oldest first, by id: the review queue is status=submitted.
export async function listExpenses(db: Pick<Tx, "select">, q: ExpenseQuery): Promise<Listed<ExpenseRecord>> {
  if (q.ownDriverId === "none") return nothingListed(q);
  const filters = and(
    q.ownDriverId ? eq(expense.driverId, q.ownDriverId) : undefined,
    q.status ? eq(expense.status, q.status) : undefined,
    q.category ? eq(expense.category, q.category) : undefined,
    q.driverId ? eq(expense.driverId, q.driverId) : undefined,
    q.truckId ? eq(expense.truckId, q.truckId) : undefined,
    q.trailerId ? eq(expense.trailerId, q.trailerId) : undefined,
    q.tripId ? eq(expense.tripId, q.tripId) : undefined,
    q.loadId ? eq(expense.loadId, q.loadId) : undefined,
    q.maintenanceId ? eq(expense.maintenanceId, q.maintenanceId) : undefined,
    q.paidBy ? eq(expense.paidBy, q.paidBy) : undefined,
    q.chargeTo ? eq(expense.chargeTo, q.chargeTo) : undefined,
    q.billable === undefined ? undefined : eq(expense.billable, q.billable),
    q.owedToDriver ? owedToDriver : undefined,
    q.from ? gte(expense.incurredOn, q.from) : undefined,
    q.to ? lte(expense.incurredOn, q.to) : undefined,
  );
  const rows = await db
    .select()
    .from(expense)
    .where(and(filters, q.after ? gt(expense.id, q.after) : undefined))
    .orderBy(asc(expense.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withLinks(db, rows), total: await countOf(db, q, expense, filters) };
}

export const TOTAL_GROUPS = ["category", "truck", "trailer", "trip", DRIVER_KIND, "load"] as const;
export type TotalGroup = (typeof TOTAL_GROUPS)[number];

const GROUP_COLUMN = {
  category: expense.category,
  truck: expense.truckId,
  trailer: expense.trailerId,
  trip: expense.tripId,
  driver: expense.driverId,
  load: expense.loadId,
} as const;

export type ExpenseTotal = {
  key: string | null;
  count: number;
  // Approved amounts, in cents, in all and by category.
  approved: number;
  byCategory: Partial<Record<ExpenseCategory, number>>;
  // What drivers are owed and owe (E5), in cents.
  reimbursements: number;
  deductions: number;
};

// Approved spending, and pay effects, over the expenses incurred between two
// days (inclusive), grouped. Approved and rejected expenses count; submitted
// and voided ones do not.
export async function expenseTotals(
  db: Pick<Tx, "select">,
  q: { from: string; to: string; groupBy: TotalGroup; ownDriverId?: string | undefined },
): Promise<ExpenseTotal[]> {
  const rows = await db
    .select()
    .from(expense)
    .where(
      and(
        between(expense.incurredOn, q.from, q.to),
        inArray(expense.status, ["approved", "rejected"]),
        q.ownDriverId ? eq(expense.driverId, q.ownDriverId) : undefined,
      ),
    )
    .orderBy(asc(GROUP_COLUMN[q.groupBy]), asc(expense.id));
  const out = new Map<string | null, ExpenseTotal>();
  for (const r of rows) {
    const key =
      q.groupBy === "category" ? r.category : (r[`${q.groupBy}Id` as keyof ExpenseRow] as string | null);
    let t = out.get(key);
    if (!t) {
      t = { key, count: 0, approved: 0, byCategory: {}, reimbursements: 0, deductions: 0 };
      out.set(key, t);
    }
    t.count += 1;
    const ok = r.approvedAmount === null ? 0 : cents(r.approvedAmount);
    t.approved += ok;
    t.byCategory[r.category] = (t.byCategory[r.category] ?? 0) + ok;
    const effect = payEffectOf(r);
    if (effect?.kind === "reimburse") t.reimbursements += Math.round(effect.amount * 100);
    if (effect?.kind === "deduct") t.deductions += Math.round(effect.amount * 100);
  }
  return [...out.values()];
}

// Approved spending on a trip or load, by category, in cents (E10).
export async function expenseSummary(
  db: Pick<Tx, "select">,
  on: { tripId: string } | { loadId: string },
): Promise<{ total: number; byCategory: Partial<Record<ExpenseCategory, number>> }> {
  const rows = await db
    .select({ category: expense.category, total: sql<string>`sum(${expense.approvedAmount})` })
    .from(expense)
    .where(
      and(
        eq(expense.status, "approved"),
        "tripId" in on ? eq(expense.tripId, on.tripId) : eq(expense.loadId, on.loadId),
      ),
    )
    .groupBy(expense.category);
  const byCategory: Partial<Record<ExpenseCategory, number>> = {};
  let total = 0;
  for (const r of rows) {
    const c = cents(r.total);
    byCategory[r.category] = c;
    total += c;
  }
  return { total, byCategory };
}

// The revenue line type that bills an expense back (E6): a lumper bills as a
// lumper line, anything else as an accessorial or other line.
const BILLED_AS: Record<ExpenseCategory, readonly RateItemType[]> = {
  fuel: ["accessorial", "other"],
  toll: ["accessorial", "other"],
  scale: ["accessorial", "other"],
  lumper: ["lumper"],
  parking: ["accessorial", "other"],
  repair: ["accessorial", "other"],
  parts: ["accessorial", "other"],
  supplies: ["accessorial", "other"],
  permit: ["accessorial", "other"],
  insurance: ["other"],
  fuel_tax: ["other"],
  wash: ["accessorial", "other"],
  other: ["accessorial", "other"],
};

export type BillableExpense = { id: string; category: ExpenseCategory; amount: number; billed: boolean };

// The approved, billable expenses on a load, each with whether the load has
// a revenue line of the type that bills it back. A reminder only: nothing
// adds a line by itself.
export async function billableExpensesOf(db: Pick<Tx, "select">, loadId: string): Promise<BillableExpense[]> {
  const rows = await db
    .select({ id: expense.id, category: expense.category, amount: expense.approvedAmount })
    .from(expense)
    .where(and(eq(expense.loadId, loadId), eq(expense.status, "approved"), eq(expense.billable, true)))
    .orderBy(asc(expense.id));
  if (!rows.length) return [];
  const lines = await db
    .select({ type: loadRateItem.type })
    .from(loadRateItem)
    .where(eq(loadRateItem.loadId, loadId));
  const types = new Set(lines.map((l) => l.type));
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    amount: Number(r.amount),
    billed: BILLED_AS[r.category].some((t) => types.has(t)),
  }));
}
