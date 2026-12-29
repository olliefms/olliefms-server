import { and, asc, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  bonusAward,
  document,
  driver,
  driverAwayDay,
  escrowAccount,
  escrowEntry,
  expense,
  type PayAdjustmentKind,
  type PayDeductionFrequency,
  type PayDeductionKind,
  type PerDiemMethod,
  payAdjustment,
  payDeduction,
  type SettlementPayMethod,
  setTenantSetting,
  settlement,
  settlementHold,
  settlementLine,
  settlementNumberCounter,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { lockFleet } from "../fleet/common.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import { byAmount, byDay, naturally, type Place, sortedBy, sorting } from "../http/sorting.js";
import { raiseNotification } from "../notifications/raise.js";
import { daysToClose, FROM_PAY } from "../perDiem/statement.js";
import {
  dayIn,
  PAY_SCHEDULE_SETTING,
  payeesOf,
  payZoneOf,
  scheduleOf,
  tenantPaySchedule,
  type Worked,
  workOut,
} from "./compute.js";
import { assertNotSettled } from "./lock.js";
import { checkSchedule, lastEndedPeriod, type PaySchedule, periodOf } from "./schedule.js";

// Every write to settlements, pay adjustments, recurring deductions and
// escrow (decisions ST5 to ST16). Approval stores a statement's lines, and a
// source on an approved statement's line is locked: trips, expenses and
// adjustments refuse changes while it stands (assertNotSettled).

export const SETTLEMENT_KIND = "settlement";
export const PAY_ADJUSTMENT_KIND = "pay_adjustment";
export const PAY_DEDUCTION_KIND = "pay_deduction";
export const ESCROW_ACCOUNT_KIND = "escrow_account";

export type SettlementRow = typeof settlement.$inferSelect;
export type SettlementLineRow = typeof settlementLine.$inferSelect;
export type PayAdjustmentRow = typeof payAdjustment.$inferSelect;
export type PayDeductionRow = typeof payDeduction.$inferSelect;
export type EscrowAccountRow = typeof escrowAccount.$inferSelect;
export type EscrowEntryRow = typeof escrowEntry.$inferSelect;

export type SettlementRecord = SettlementRow & {
  driverName: string;
  // Stored for an approved statement; worked out live for a draft.
  worked: Worked;
  escrow: Array<{ id: string; name: string; balance: number }>;
};

const badInput = (detail: string, path = "body") =>
  new Problem(400, "validation", "Bad Request", detail, { errors: [{ path, message: detail }] });
const settlementState = (detail: string) => new Problem(409, "settlement-state", "Conflict", detail);
const escrowClosed = (escrowAccountId?: string) =>
  new Problem(
    409,
    "escrow-closed",
    "Conflict",
    "This escrow account is closed: money no longer goes in or out through statements",
    escrowAccountId ? { escrowAccountId } : undefined,
  );
const amountColumn = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const c = (v: number | string) => Math.round(Number(v) * 100);

// ---------------------------------------------------------------------------
// Pay schedules (ST5)

export async function setTenantPaySchedule(tx: Tx, actor: SignedIn, s: PaySchedule | null): Promise<void> {
  checkSchedule(s);
  const before = await tenantPaySchedule(tx);
  await setTenantSetting(tx, PAY_SCHEDULE_SETTING, s);
  if (JSON.stringify(before) === JSON.stringify(s)) return;
  writeEvent(tx, {
    type: "pay_schedule.updated",
    entityKind: "pay_schedule",
    entityId: PAY_SCHEDULE_SETTING,
    actor,
    payload: { changed: ["paySchedule"], before: { paySchedule: before }, after: { paySchedule: s } },
  });
}

// ---------------------------------------------------------------------------
// Locks (ST9)

// The approved statement a source is on, if any.
// ---------------------------------------------------------------------------
// Statements

async function nextSettlementNumber(tx: Tx, today: string): Promise<string> {
  const year = Number(today.slice(0, 4));
  for (;;) {
    const [row] = await tx
      .insert(settlementNumberCounter)
      .values({ year, last: 1 })
      .onConflictDoUpdate({
        target: [settlementNumberCounter.tenantId, settlementNumberCounter.year],
        set: { last: sql`${settlementNumberCounter.last} + 1` },
      })
      .returning({ last: settlementNumberCounter.last });
    if (!row) throw new Error("nextSettlementNumber: no counter row");
    const candidate = `ST-${year}-${String(row.last).padStart(4, "0")}`;
    const [taken] = await tx
      .select({ id: settlement.id })
      .from(settlement)
      .where(sql`lower(${settlement.settlementNumber}) = lower(${candidate})`);
    if (!taken) return candidate;
  }
}

function storedPerDiem(lines: SettlementLineRow[]): Worked["perDiem"] {
  const mine = lines.filter((l) => l.kind === "per_diem" || l.kind === "per_diem_excess");
  if (!mine.length) return null;
  const sum = (kind: SettlementLineRow["kind"]) =>
    mine.reduce((n, l) => (l.kind === kind ? n + c(l.amount) : n), 0) / 100;
  return {
    method: mine[0]?.detail?.method as PerDiemMethod,
    taxFree: sum("per_diem"),
    overLimit: sum("per_diem_excess"),
    claims: [],
    toReview: [],
    homeMissing: false,
    termsIncomplete: false,
    notOver: [],
    withoutMiles: [],
    waiting: [],
    fromPay: lines.reduce((n, l) => (l.detail?.[FROM_PAY] ? n - c(l.amount) : n), 0) / 100,
  };
}

async function storedWorked(db: Pick<Tx, "select">, row: SettlementRow): Promise<Worked> {
  const lines = await db
    .select()
    .from(settlementLine)
    .where(eq(settlementLine.settlementId, row.id))
    .orderBy(asc(settlementLine.position));
  return {
    lines: lines.map((l) => ({
      kind: l.kind,
      driverId: l.driverId,
      occurredOn: l.occurredOn,
      description: l.description,
      amount: Number(l.amount),
      itemKey: "",
      tripId: l.tripId,
      expenseId: l.expenseId,
      adjustmentId: l.adjustmentId,
      deductionId: l.deductionId,
      carriedFromId: l.carriedFromId,
      ...(typeof l.detail?.due === "number" ? { due: l.detail.due as number } : {}),
      detail: l.detail ?? null,
    })),
    held: [],
    skipped: [],
    earnings: Number(row.earnings),
    deductions: Number(row.deductions),
    netPay: Number(row.netPay),
    carriedOut: Number(row.carriedOut),
    incomplete: [],
    perDiem: storedPerDiem(lines),
    minimumPay: null,
  };
}

export async function escrowBalances(db: Pick<Tx, "select">, driverIds: string[]) {
  if (!driverIds.length) return [];
  return db
    .select({
      id: escrowAccount.id,
      driverId: escrowAccount.driverId,
      name: escrowAccount.name,
      targetAmount: escrowAccount.targetAmount,
      minimumAmount: escrowAccount.minimumAmount,
      closedOn: escrowAccount.closedOn,
      balance: sql<string>`coalesce((select sum(e.amount) from ${escrowEntry} e where e.account_id = ${escrowAccount}.id), 0)`,
    })
    .from(escrowAccount)
    .where(inArray(escrowAccount.driverId, driverIds))
    .orderBy(asc(escrowAccount.createdAt));
}

async function recordOf(db: Pick<Tx, "select">, row: SettlementRow): Promise<SettlementRecord> {
  const [d] = await db.select({ name: driver.name }).from(driver).where(eq(driver.id, row.driverId));
  const worked = row.approvedAt ? await storedWorked(db, row) : await workOut(db, row);
  const payees = [...new Set([row.driverId, ...worked.lines.map((l) => l.driverId)])];
  const escrow = (await escrowBalances(db, payees))
    .filter((a) => a.closedOn === null || Number(a.balance) !== 0)
    .map((a) => ({ id: a.id, name: a.name, balance: Number(a.balance) }));
  return { ...row, driverName: d?.name ?? "", worked, escrow };
}

// Whose a draft is.
export const statementDriver = (db: Pick<Tx, "select">, id: string) =>
  db
    .select({ driverId: settlement.driverId })
    .from(settlement)
    .where(and(eq(settlement.id, id), isNull(settlement.approvedAt)));

export async function findSettlement(
  db: Pick<Tx, "select">,
  id: string,
): Promise<SettlementRecord | undefined> {
  const [row] = await db.select().from(settlement).where(eq(settlement.id, id));
  return row ? recordOf(db, row) : undefined;
}

export type SettlementQuery = Paging &
  Place & {
    driverId?: string | undefined;
    status?: "draft" | "approved" | "paid" | undefined;
    // A driver's own: approved and paid only.
    own?: string | "none" | undefined;
  };

// What the list can be sorted by (src/http/sorting.ts).
const SETTLEMENT_SORTS = {
  payDate: [byDay(settlement.payDate)],
  driverName: [naturally(sql`(select d.name from ${driver} d where d.id = ${settlement}.driver_id)`)],
  // A draft has none stored: it is worked out as it is read.
  netPay: [byAmount(settlement.netPay)],
};

export async function listSettlements(
  db: Pick<Tx, "select">,
  q: SettlementQuery,
): Promise<Listed<SettlementRecord>> {
  if (q.own === "none") return nothingListed(q);
  const filters = and(
    q.own ? and(eq(settlement.driverId, q.own), isNotNull(settlement.approvedAt)) : undefined,
    q.driverId ? eq(settlement.driverId, q.driverId) : undefined,
    q.status ? eq(settlement.status, q.status) : undefined,
  );
  const by = sorting(settlement.id, SETTLEMENT_SORTS, { ...q, order: "newest" });
  const rows = await db
    .select({ row: settlement, key: by.key })
    .from(settlement)
    .where(and(filters, by.after))
    .orderBy(...by.by)
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return {
    rows: await Promise.all(rows.map((r) => recordOf(db, r.row))),
    total: await countOf(db, q, settlement, filters),
    ...sortedBy(q, rows),
  };
}

async function lockSettlement(tx: Tx, id: string): Promise<SettlementRow | undefined> {
  const [row] = await tx.select().from(settlement).where(eq(settlement.id, id)).for("update");
  return row;
}

const settlementEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated" | "deleted",
  row: Pick<SettlementRow, "id" | "driverId">,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${SETTLEMENT_KIND}.${type}`,
    entityKind: SETTLEMENT_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, driverId: row.driverId },
  });

export type CreateSettlementInput = {
  driverId: string;
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
  payDate?: string | undefined;
  driverNotes?: string | null | undefined;
  internalNotes?: string | null | undefined;
};

// A draft for a driver: the period that holds periodEnd (or the latest one
// that has ended) on the driver's schedule, or the dates given.
// A statement ends after the driver's last approved one, so statements stay
// in periodEnd order (reopening and carried balances rely on it).
async function lastApproved(db: Pick<Tx, "select">, driverId: string) {
  const [last] = await db
    .select({ end: settlement.periodEnd, number: settlement.settlementNumber })
    .from(settlement)
    .where(and(eq(settlement.driverId, driverId), isNotNull(settlement.approvedAt)))
    .orderBy(desc(settlement.periodEnd))
    .limit(1);
  return last;
}

async function assertAfterLastApproved(db: Pick<Tx, "select">, driverId: string, end: string) {
  const last = await lastApproved(db, driverId);
  if (last && end <= last.end) {
    throw new Problem(
      409,
      "settlement-period",
      "Conflict",
      `Statement ${last.number} already runs to ${last.end}; a new one ends after it`,
    );
  }
}

export async function createSettlement(
  tx: Tx,
  actor: SignedIn,
  input: CreateSettlementInput,
  now = new Date(),
): Promise<SettlementRecord> {
  const [d] = await tx
    .select({ id: driver.id, through: driver.settlesThroughDriverId })
    .from(driver)
    .where(eq(driver.id, input.driverId))
    .for("share");
  if (!d) throw badInput("No such driver", "driverId");
  if (d.through) {
    throw new Problem(
      409,
      "settles-through",
      "Conflict",
      "This driver settles through another driver: their pay goes on that driver's statement",
      { driverId: d.through },
    );
  }
  const zone = await payZoneOf(tx, d.id);
  const today = dayIn(now, zone);
  let period: { start: string; end: string; payDate: string };
  if (input.periodStart && input.periodEnd) {
    if (input.periodEnd < input.periodStart) throw badInput("periodEnd is before periodStart", "periodEnd");
    period = { start: input.periodStart, end: input.periodEnd, payDate: input.payDate ?? input.periodEnd };
  } else {
    const schedule = await scheduleOf(tx, d.id);
    if (!schedule) {
      throw new Problem(
        409,
        "pay-schedule-missing",
        "Conflict",
        "No pay schedule for this driver: set one in their pay plan or for the company (PUT /v1/settings/pay-schedule), or give periodStart and periodEnd",
      );
    }
    period = input.periodEnd ? periodOf(schedule, input.periodEnd) : lastEndedPeriod(schedule, today);
    if (input.payDate) period.payDate = input.payDate;
  }
  await assertAfterLastApproved(tx, d.id, period.end);
  let row: SettlementRow;
  try {
    [row] = (await tx
      .insert(settlement)
      .values({
        driverId: d.id,
        periodStart: period.start,
        periodEnd: period.end,
        payDate: period.payDate,
        driverNotes: input.driverNotes ?? null,
        internalNotes: input.internalNotes ?? null,
        createdBy: actor.principalId,
      })
      .returning()) as [SettlementRow];
  } catch (err) {
    if (pgErrorOf(err)?.code === UNIQUE_VIOLATION) {
      throw new Problem(
        409,
        "settlement-draft-exists",
        "Conflict",
        "This driver already has a draft statement",
      );
    }
    throw err;
  }
  settlementEvent(tx, actor, "created", row, {});
  return recordOf(tx, row);
}

// Drafts for every driver with something payable by the period's end who has
// no draft yet (running a pay period). Drivers with no schedule are skipped.
export async function runPayPeriod(
  tx: Tx,
  actor: SignedIn,
  input: { periodEnd?: string | undefined; terminalId?: string | undefined },
  now = new Date(),
): Promise<{ created: SettlementRecord[]; skipped: Array<{ driverId: string; reason: string }> }> {
  const drivers = await tx
    .select({ id: driver.id })
    .from(driver)
    .where(
      and(
        isNull(driver.archivedAt),
        isNull(driver.settlesThroughDriverId),
        input.terminalId ? eq(driver.terminalId, input.terminalId) : undefined,
        sql`not exists (select 1 from ${settlement} s where s.driver_id = ${driver}.id and s.approved_at is null)`,
      ),
    )
    .orderBy(asc(driver.name));
  const created: SettlementRecord[] = [];
  const skipped: Array<{ driverId: string; reason: string }> = [];
  for (const d of drivers) {
    const schedule = await scheduleOf(tx, d.id);
    if (!schedule) {
      skipped.push({ driverId: d.id, reason: "pay-schedule-missing" });
      continue;
    }
    const today = dayIn(now, await payZoneOf(tx, d.id));
    const period = input.periodEnd ? periodOf(schedule, input.periodEnd) : lastEndedPeriod(schedule, today);
    const probe = await workOut(tx, {
      id: "00000000-0000-0000-0000-000000000000",
      driverId: d.id,
      periodStart: period.start,
      periodEnd: period.end,
    });
    if (!probe.lines.some((l) => l.kind !== "deduction")) continue;
    // Checked here rather than caught: a failed insert would abort the whole
    // run, and events can't be written from a savepoint.
    const last = await lastApproved(tx, d.id);
    if (last && period.end <= last.end) {
      // A minimum alone is always payable, so it says nothing of a period done.
      if (probe.lines.every((l) => l.kind === "deduction" || l.kind === "minimum_pay")) continue;
      skipped.push({ driverId: d.id, reason: "settlement-period" });
      continue;
    }
    created.push(await createSettlement(tx, actor, { driverId: d.id, periodEnd: period.end }, now));
  }
  return { created, skipped };
}

export type SettlementPatch = {
  periodStart?: string | undefined;
  periodEnd?: string | undefined;
  payDate?: string | undefined;
  driverNotes?: string | null | undefined;
  internalNotes?: string | null | undefined;
  minimumPayDaysMissed?: number | null | undefined;
};

export async function updateSettlement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: SettlementPatch,
): Promise<SettlementRecord | undefined> {
  const before = await lockSettlement(tx, id);
  if (!before) return undefined;
  const was = await recordOf(tx, before);
  const next: Partial<SettlementRow> = {};
  const changed: string[] = [];
  for (const key of ["periodStart", "periodEnd", "payDate", "driverNotes"] as const) {
    const value = patch[key];
    if (value === undefined || value === before[key]) continue;
    if (before.approvedAt) throw settlementState(`Only a draft's ${key} changes; reopen the statement first`);
    (next as Record<string, unknown>)[key] = value;
    changed.push(key);
  }
  if (patch.internalNotes !== undefined && patch.internalNotes !== before.internalNotes) {
    next.internalNotes = patch.internalNotes;
    changed.push("internalNotes");
  }
  // Days missed are those of the period: other dates, and they are asked anew.
  const missed =
    patch.minimumPayDaysMissed !== undefined
      ? patch.minimumPayDaysMissed
      : next.periodStart || next.periodEnd
        ? null
        : undefined;
  if (
    missed !== undefined &&
    missed !== (before.minimumPayDaysMissed === null ? null : Number(before.minimumPayDaysMissed))
  ) {
    if (before.approvedAt)
      throw settlementState("Only a draft's minimumPayDaysMissed changes; reopen the statement first");
    next.minimumPayDaysMissed = missed === null ? null : missed.toFixed(1);
    changed.push("minimumPayDaysMissed");
  }
  if (!changed.length) return was;
  const start = next.periodStart ?? before.periodStart;
  const end = next.periodEnd ?? before.periodEnd;
  if (end < start) throw badInput("periodEnd is before periodStart", "periodEnd");
  if (next.periodEnd) await assertAfterLastApproved(tx, before.driverId, end);
  const [row] = (await tx.update(settlement).set(next).where(eq(settlement.id, id)).returning()) as [
    SettlementRow,
  ];
  const now = await recordOf(tx, row);
  settlementEvent(tx, actor, "updated", row, changePayload(SETTLEMENT_KIND, was, now, changed));
  return now;
}

// Holds an item over to the next statement, or lets it back on (ST6).
export async function setHold(
  tx: Tx,
  actor: SignedIn,
  id: string,
  itemKey: string,
  held: boolean,
): Promise<SettlementRecord | undefined> {
  const before = await lockSettlement(tx, id);
  if (!before) return undefined;
  if (before.approvedAt) throw settlementState("Items are held on a draft only; reopen the statement first");
  if (
    !/^(trip:[0-9a-f-]{36}:[0-9a-f-]{36}|(expense|adjustment|deduction|carried|per_diem):[0-9a-f-]{36})$/.test(
      itemKey,
    )
  )
    throw badInput("Not an item key", "itemKey");
  const was = await recordOf(tx, before);
  if (held) {
    const known = [...was.worked.lines, ...was.worked.held].some((l) => l.itemKey === itemKey);
    if (!known) throw badInput("That item is not on this statement", "itemKey");
    await tx.insert(settlementHold).values({ settlementId: id, itemKey }).onConflictDoNothing();
  } else {
    await tx
      .delete(settlementHold)
      .where(and(eq(settlementHold.settlementId, id), eq(settlementHold.itemKey, itemKey)));
  }
  const [row] = (await tx
    .update(settlement)
    .set({ updatedAt: new Date() })
    .where(eq(settlement.id, id))
    .returning()) as [SettlementRow];
  const now = await recordOf(tx, row);
  settlementEvent(tx, actor, "updated", row, { changed: ["held"], itemKey, held });
  return now;
}

// What the approver saw the draft come to; one left out is not checked.
const TOTALS = ["earnings", "deductions", "netPay", "carriedOut"] as const;
export type SeenTotals = { [K in (typeof TOTALS)[number] | "perDiemTaxFree"]?: number | undefined };

// Approves a draft (ST8): number, frozen lines, escrow moves, the lock.
export async function approveSettlement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  saw: SeenTotals = {},
  now = new Date(),
): Promise<SettlementRecord | undefined> {
  // Trip writes take the fleet lock first; so does approval, so a trip can't
  // be reopened between the read of its pay and the line that locks it.
  await lockFleet(tx);
  const before = await lockSettlement(tx, id);
  if (!before) return undefined;
  if (before.approvedAt) throw settlementState("This statement is already approved");
  const was = await recordOf(tx, before);
  // Lock what it counts, in id order, then work it out again under the locks.
  const first = was.worked;
  const expenseIds = first.lines
    .map((l) => l.expenseId)
    .filter((v): v is string => v !== null)
    .sort();
  const adjustmentIds = first.lines
    .map((l) => l.adjustmentId)
    .filter((v): v is string => v !== null)
    .sort();
  if (expenseIds.length)
    await tx
      .select({ id: expense.id })
      .from(expense)
      .where(inArray(expense.id, expenseIds))
      .orderBy(asc(expense.id))
      .for("update");
  if (adjustmentIds.length)
    await tx
      .select({ id: payAdjustment.id })
      .from(payAdjustment)
      .where(inArray(payAdjustment.id, adjustmentIds))
      .orderBy(asc(payAdjustment.id))
      .for("update");
  // Escrow accounts too: how much a deposit takes depends on the balance. An
  // adjustment may name one of a driver this one no longer settles through.
  const payeeIds = (await payeesOf(tx, before.driverId)).map((p) => p.id);
  await tx
    .select({ id: escrowAccount.id })
    .from(escrowAccount)
    .where(
      or(
        inArray(escrowAccount.driverId, payeeIds),
        inArray(
          escrowAccount.id,
          first.lines.map((l) => l.detail?.escrowAccountId as string | null).filter((v) => !!v) as string[],
        ),
      ),
    )
    .orderBy(asc(escrowAccount.id))
    .for("update");
  // The days per diem counts, in the order the per_diem.count job takes them.
  await tx
    .select({ day: driverAwayDay.day })
    .from(driverAwayDay)
    .where(and(inArray(driverAwayDay.driverId, payeeIds), isNull(driverAwayDay.settlementId)))
    .orderBy(asc(driverAwayDay.driverId), asc(driverAwayDay.day))
    .for("update");
  const worked = await workOut(tx, before);
  // Anything that turned up between the two reads isn't locked: start again.
  const lockedExpenses = new Set(expenseIds);
  const lockedAdjustments = new Set(adjustmentIds);
  if (
    worked.lines.some(
      (l) =>
        (l.expenseId !== null && !lockedExpenses.has(l.expenseId)) ||
        (l.adjustmentId !== null && !lockedAdjustments.has(l.adjustmentId)),
    )
  ) {
    throw new Problem(
      409,
      "settlement-changed",
      "Conflict",
      "Items were added to this statement while it was being approved; review it and approve again",
    );
  }
  // The approver's figures, against the ones about to be stored.
  const taxFree = worked.perDiem?.taxFree ?? 0;
  if (
    TOTALS.some((k) => saw[k] !== undefined && c(saw[k]) !== c(worked[k])) ||
    (saw.perDiemTaxFree !== undefined && c(saw.perDiemTaxFree) !== c(taxFree))
  ) {
    throw new Problem(
      409,
      "settlement-changed",
      "Conflict",
      "This statement comes to something else than when it was reviewed; review it and approve again",
      { ...Object.fromEntries(TOTALS.map((k) => [k, worked[k]])), perDiemTaxFree: taxFree },
    );
  }
  if (worked.incomplete.length) {
    throw new Problem(
      409,
      "pay-incomplete",
      "Conflict",
      "Some trips' pay can't be worked out yet (a rate, or the trip's loaded or deadhead miles, is not set): set it, or hold the trip over",
      { tripIds: worked.incomplete },
    );
  }
  const perDiem = worked.perDiem;
  if (perDiem) {
    const review = (detail: string, extra: Record<string, unknown>) =>
      new Problem(409, "per-diem-review", "Conflict", detail, extra);
    if (perDiem.homeMissing && worked.lines.some((l) => l.kind === "trip_pay"))
      throw review(
        "Per diem can't be counted: the driver has no home place with coordinates. Set their terminal's facility, or a homeFacilityId in their per diem terms",
        { homeMissing: true },
      );
    if (perDiem.termsIncomplete)
      throw review("The driver's per diem terms have a method and no amount, or no first day: set them", {
        termsIncomplete: true,
      });
    if (perDiem.toReview.length)
      throw review(
        "Some of the driver's days away are unclear: confirm or correct them, or hold the per diem over (paid per mile: the trips)",
        { days: perDiem.toReview },
      );
    if (perDiem.notOver.length)
      throw review(
        "A trip paid per diem by the mile ended today, and its days are known once the day is over: approve tomorrow, or hold the trip over",
        { tripIds: perDiem.notOver },
      );
  }
  const minimum = worked.minimumPay;
  if (minimum?.rateMissing)
    throw new Problem(
      409,
      "minimum-pay-review",
      "Conflict",
      "The driver is short of the minimum miles and there is no rate to pay them at: set ratePerMile in the minimum pay terms, or the driver's loadedRatePerMile",
      { rateMissing: true },
    );
  if (minimum?.needsReview)
    throw new Problem(
      409,
      "minimum-pay-review",
      "Conflict",
      "The driver's pay is made up to the minimum and there are days without a trip: say how many of them the driver wasn't available (minimumPayDaysMissed, 0 for none)",
      { daysWithoutTrip: minimum.daysWithoutTrip },
    );
  // An escrow withdrawal can't take more than the account holds, nor leave
  // less than its minimum unless the driver leaves by the period's end, and a
  // closed account takes nothing.
  const moves = worked.lines.flatMap((l) => {
    const account = l.detail?.escrowAccountId as string | null | undefined;
    const cents = c(l.amount as number);
    return account && cents !== 0 ? [{ account, cents }] : [];
  });
  const drawn = new Map<string, number>();
  for (const m of moves) drawn.set(m.account, (drawn.get(m.account) ?? 0) + m.cents);
  const accounts = drawn.size
    ? await tx
        .select({
          id: escrowAccount.id,
          driverId: escrowAccount.driverId,
          name: escrowAccount.name,
          minimum: escrowAccount.minimumAmount,
          closedOn: escrowAccount.closedOn,
          terminatedOn: driver.terminatedOn,
        })
        .from(escrowAccount)
        .innerJoin(driver, eq(driver.id, escrowAccount.driverId))
        .where(inArray(escrowAccount.id, [...drawn.keys()]))
    : [];
  const zone = await payZoneOf(tx, before.driverId);
  const today = dayIn(now, zone);
  const closed = accounts.find((a) => a.closedOn !== null);
  if (closed) throw escrowClosed(closed.id);
  const balances = await escrowBalances(tx, [...new Set(accounts.map((a) => a.driverId))]);
  for (const [account, delta] of drawn) {
    // A deposit's line is negative pay and a positive escrow move; a withdrawal the reverse.
    const balance = c(balances.find((b) => b.id === account)?.balance ?? 0);
    if (balance - delta < 0) {
      throw new Problem(
        409,
        "escrow-balance",
        "Conflict",
        "An escrow withdrawal is more than the account holds",
        {
          escrowAccountId: account,
        },
      );
    }
    const a = accounts.find((x) => x.id === account);
    const left = a?.terminatedOn && a.terminatedOn <= before.periodEnd;
    const withdrawn = moves.some((m) => m.account === account && m.cents > 0);
    if (a?.minimum && withdrawn && !left && balance - delta < c(a.minimum)) {
      throw new Problem(
        409,
        "escrow-minimum",
        "Conflict",
        `This withdrawal leaves less than the minimum of ${a.minimum} in ${a.name}: change it, or lower or clear the account's minimumAmount`,
        { escrowAccountId: account, minimumAmount: Number(a.minimum), balance: (balance - delta) / 100 },
      );
    }
  }
  const number = before.settlementNumber ?? (await nextSettlementNumber(tx, today));
  try {
    let position = 0;
    for (const l of worked.lines) {
      position += 1;
      await tx.insert(settlementLine).values({
        settlementId: id,
        position,
        kind: l.kind,
        driverId: l.driverId,
        occurredOn: l.occurredOn,
        description: l.description,
        amount: amountColumn(l.amount as number),
        tripId: l.tripId,
        expenseId: l.expenseId,
        adjustmentId: l.adjustmentId,
        deductionId: l.deductionId,
        carriedFromId: l.carriedFromId,
        detail: l.due === undefined ? l.detail : { ...(l.detail ?? {}), due: l.due },
      });
    }
  } catch (err) {
    if (pgErrorOf(err)?.code === UNIQUE_VIOLATION) {
      throw new Problem(
        409,
        "settled",
        "Conflict",
        "Another statement was approved with some of these items; reload this one",
      );
    }
    throw err;
  }
  // Those who settle through this driver are paid none, and their days are
  // closed too: settling for themselves later doesn't bring them back.
  const through = payeeIds.filter((p) => p !== before.driverId);
  for (const driverId of through) {
    const days = await daysToClose(tx, driverId, { id, periodEnd: before.periodEnd });
    if (days.length)
      await tx
        .update(driverAwayDay)
        .set({ settlementId: id, settledMethod: "none" })
        .where(and(eq(driverAwayDay.driverId, driverId), inArray(driverAwayDay.day, days)));
  }
  if (perDiem?.claims.length)
    await tx
      .update(driverAwayDay)
      .set({ settlementId: id, settledMethod: perDiem.method })
      .where(and(eq(driverAwayDay.driverId, before.driverId), inArray(driverAwayDay.day, perDiem.claims)));
  // One entry per line, so a deposit and a withdrawal both show.
  for (const { account, cents } of moves) {
    await tx.insert(escrowEntry).values({
      accountId: account,
      kind: cents < 0 ? "deposit" : "withdrawal",
      amount: amountColumn(-cents / 100),
      occurredOn: before.periodEnd,
      note: `Statement ${number}`,
      settlementId: id,
      createdBy: actor.principalId,
    });
  }
  const [row] = (await tx
    .update(settlement)
    .set({
      settlementNumber: number,
      approvedAt: now,
      approvedBy: actor.principalId,
      earnings: amountColumn(worked.earnings),
      deductions: amountColumn(worked.deductions),
      netPay: amountColumn(worked.netPay),
      carriedOut: amountColumn(worked.carriedOut),
    })
    .where(eq(settlement.id, id))
    .returning()) as [SettlementRow];
  const record = await recordOf(tx, row);
  settlementEvent(tx, actor, "updated", row, {
    ...changePayload(SETTLEMENT_KIND, was, record, ["status"]),
    number,
  });
  const [d] = await tx
    .select({ principalId: driver.principalId })
    .from(driver)
    .where(eq(driver.id, row.driverId));
  if (d?.principalId) {
    raiseNotification(tx, {
      type: "settlement.approved",
      entity: { kind: SETTLEMENT_KIND, id },
      data: { number, netPay: worked.netPay, payDate: row.payDate, periodEnd: row.periodEnd },
      target: { kind: "principal", principalId: d.principalId },
      key: `settlement.approved:${id}:${now.toISOString()}`,
    });
  }
  return record;
}

// Back to draft (ST8): its lines and escrow moves go, its number stays. Not
// once paid, nor while a later statement is approved.
export async function reopenSettlement(
  tx: Tx,
  actor: SignedIn,
  id: string,
): Promise<SettlementRecord | undefined> {
  await lockFleet(tx);
  const before = await lockSettlement(tx, id);
  if (!before) return undefined;
  if (!before.approvedAt) throw settlementState("This statement is a draft already");
  if (before.paidOn)
    throw settlementState("A paid statement never changes: correct it with an adjustment on the next one");
  const [later] = await tx
    .select({ number: settlement.settlementNumber })
    .from(settlement)
    .where(
      and(
        eq(settlement.driverId, before.driverId),
        isNotNull(settlement.approvedAt),
        gt(settlement.periodEnd, before.periodEnd),
      ),
    )
    .limit(1);
  if (later) throw settlementState(`Statement ${later.number} comes after this one: reopen it first`);
  const [draft] = await tx
    .select({ id: settlement.id })
    .from(settlement)
    .where(and(eq(settlement.driverId, before.driverId), isNull(settlement.approvedAt)));
  if (draft)
    throw new Problem(
      409,
      "settlement-draft-exists",
      "Conflict",
      "This driver has a draft statement: delete it first",
    );
  const was = await recordOf(tx, before);
  await tx.delete(escrowEntry).where(eq(escrowEntry.settlementId, id));
  await tx.delete(settlementLine).where(eq(settlementLine.settlementId, id));
  await tx
    .update(driverAwayDay)
    .set({ settlementId: null, settledMethod: null })
    .where(eq(driverAwayDay.settlementId, id));
  const [row] = (await tx
    .update(settlement)
    .set({
      approvedAt: null,
      approvedBy: null,
      earnings: null,
      deductions: null,
      netPay: null,
      carriedOut: null,
    })
    .where(eq(settlement.id, id))
    .returning()) as [SettlementRow];
  const record = await recordOf(tx, row);
  settlementEvent(tx, actor, "updated", row, changePayload(SETTLEMENT_KIND, was, record, ["status"]));
  return record;
}

export async function paySettlement(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: { paidOn: string; method: SettlementPayMethod; reference?: string | null | undefined },
  now = new Date(),
): Promise<SettlementRecord | undefined> {
  const before = await lockSettlement(tx, id);
  if (!before) return undefined;
  if (!before.approvedAt) throw settlementState("Approve the statement before recording its payment");
  if (before.paidOn) throw settlementState("This statement is paid already");
  const was = await recordOf(tx, before);
  const [row] = (await tx
    .update(settlement)
    .set({
      paidOn: input.paidOn,
      paidMethod: input.method,
      paidReference: input.reference ?? null,
      paidAt: now,
      paidBy: actor.principalId,
    })
    .where(eq(settlement.id, id))
    .returning()) as [SettlementRow];
  const record = await recordOf(tx, row);
  settlementEvent(
    tx,
    actor,
    "updated",
    row,
    changePayload(SETTLEMENT_KIND, was, record, ["status", "payment"]),
  );
  return record;
}

export async function deleteSettlement(
  tx: Tx,
  actor: SignedIn,
  id: string,
): Promise<SettlementRow | undefined> {
  const before = await lockSettlement(tx, id);
  if (!before) return undefined;
  if (before.approvedAt)
    throw settlementState("Only a draft is deleted; an approved statement is reopened first");
  await tx
    .update(driverAwayDay)
    .set({ settlementId: null, settledMethod: null })
    .where(eq(driverAwayDay.settlementId, id));
  await tx.delete(settlement).where(eq(settlement.id, id));
  settlementEvent(tx, actor, "deleted", before, {});
  return before;
}

// ---------------------------------------------------------------------------
// Adjustments (ST11)

export type AdjustmentInput = {
  driverId: string;
  kind: PayAdjustmentKind;
  amount: number;
  occurredOn?: string | undefined;
  note: string;
  reference?: string | null | undefined;
  settlementId?: string | null | undefined;
  correctsSettlementId?: string | null | undefined;
  escrowAccountId?: string | null | undefined;
  documentId?: string | null | undefined;
  waiveDocuments?: string | undefined;
};

const adjustmentEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  row: PayAdjustmentRow,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${PAY_ADJUSTMENT_KIND}.${type}`,
    entityKind: PAY_ADJUSTMENT_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, driverId: row.driverId },
  });

// The statement driver a driver's pay goes to (ST7).
async function statementDriverOf(
  tx: Pick<Tx, "select">,
  driverId: string,
): Promise<{ id: string; classification: string } | undefined> {
  const [d] = await tx
    .select({ id: driver.id, through: driver.settlesThroughDriverId, classification: driver.classification })
    .from(driver)
    .where(eq(driver.id, driverId));
  if (!d) return undefined;
  return { id: d.through ?? d.id, classification: d.classification };
}

async function checkAdjustmentLinks(
  tx: Tx,
  row: {
    driverId: string;
    kind: PayAdjustmentKind;
    settlementId: string | null;
    correctsSettlementId: string | null;
    escrowAccountId: string | null;
    documentId: string | null;
    documentsWaivedReason: string | null;
  },
) {
  const owner = await statementDriverOf(tx, row.driverId);
  if (!owner) throw badInput("No such driver", "driverId");
  if (row.settlementId) {
    const [s] = await tx.select().from(settlement).where(eq(settlement.id, row.settlementId)).for("share");
    if (!s || s.driverId !== owner.id) throw badInput("No such statement for this driver", "settlementId");
    if (s.approvedAt) throw settlementState("An adjustment goes straight onto a draft statement only");
  }
  if (row.correctsSettlementId) {
    const [s] = await tx.select().from(settlement).where(eq(settlement.id, row.correctsSettlementId));
    if (!s || s.driverId !== owner.id)
      throw badInput("No such statement for this driver", "correctsSettlementId");
    if (!s.approvedAt)
      throw badInput("Only an approved or paid statement is corrected", "correctsSettlementId");
  }
  if (row.kind === "escrow_withdrawal") {
    if (!row.escrowAccountId)
      throw badInput("An escrow withdrawal names its escrowAccountId", "escrowAccountId");
    const [a] = await tx.select().from(escrowAccount).where(eq(escrowAccount.id, row.escrowAccountId));
    // The payee's own account, or the statement driver's (ST7).
    if (!a || (a.driverId !== owner.id && a.driverId !== row.driverId))
      throw badInput("No such escrow account for this driver", "escrowAccountId");
    if (a.closedOn) throw escrowClosed();
  } else if (row.escrowAccountId) {
    throw badInput("Only an escrow withdrawal names an escrow account", "escrowAccountId");
  }
  if (row.documentId) {
    const [doc] = await tx
      .select({ id: document.id })
      .from(document)
      .where(and(eq(document.id, row.documentId), isNull(document.archivedAt)));
    if (!doc) throw badInput("No such document", "documentId");
  }
  // Truth in Leasing (376.12(h)): a chargeback to a leased owner-operator has
  // the paper behind it, or a reason why not.
  const leased = owner.classification === "owner_operator" || owner.classification === "lease_purchase";
  if (row.kind === "chargeback" && leased && !row.documentId && !row.documentsWaivedReason) {
    throw new Problem(
      409,
      "documents-missing",
      "Conflict",
      "A chargeback to an owner-operator needs the document behind it (documentId), or waiveDocuments with a reason",
      { missing: ["document"] },
    );
  }
}

export async function createAdjustment(tx: Tx, actor: SignedIn, input: AdjustmentInput, now = new Date()) {
  const occurredOn = input.occurredOn ?? dayIn(now, await payZoneOf(tx, input.driverId));
  const values = {
    driverId: input.driverId,
    kind: input.kind,
    settlementId: input.settlementId ?? null,
    correctsSettlementId: input.correctsSettlementId ?? null,
    escrowAccountId: input.escrowAccountId ?? null,
    documentId: input.documentId ?? null,
    documentsWaivedReason: input.waiveDocuments ?? null,
  };
  await checkAdjustmentLinks(tx, values);
  const [row] = (await tx
    .insert(payAdjustment)
    .values({
      ...values,
      amount: amountColumn(input.amount),
      occurredOn,
      note: input.note,
      reference: input.reference ?? null,
      createdBy: actor.principalId,
    })
    .returning()) as [PayAdjustmentRow];
  adjustmentEvent(tx, actor, "created", row, {});
  return row;
}

async function lockAdjustment(tx: Tx, id: string) {
  const [row] = await tx.select().from(payAdjustment).where(eq(payAdjustment.id, id)).for("update");
  return row;
}

export type AdjustmentPatch = {
  [K in "amount" | "occurredOn" | "note" | "reference" | "settlementId" | "documentId" | "waiveDocuments"]?:
    | AdjustmentInput[K]
    | undefined;
};

// A bonus the office approved is changed where it was decided, so that the
// driver's bonus and their pay never say different things.
async function assertNoBonus(tx: Tx, id: string) {
  const [award] = await tx
    .select({ id: bonusAward.id })
    .from(bonusAward)
    .where(and(eq(bonusAward.adjustmentId, id), isNull(bonusAward.undoneAt)));
  if (award)
    throw new Problem(
      409,
      "bonus-decided",
      "Conflict",
      "This pays a bonus that was approved. Undo that approval instead, then decide the bonus again",
      { bonusAwardId: award.id },
    );
}

export async function updateAdjustment(tx: Tx, actor: SignedIn, id: string, patch: AdjustmentPatch) {
  // Statements before the adjustment, the order approval takes them in, so
  // an edit and an approval wait on each other instead of deadlocking.
  const [peek] = await tx
    .select({ settlementId: payAdjustment.settlementId })
    .from(payAdjustment)
    .where(eq(payAdjustment.id, id));
  const drafts = [
    ...new Set([peek?.settlementId, patch.settlementId].filter((v): v is string => !!v)),
  ].sort();
  if (drafts.length)
    await tx
      .select({ id: settlement.id })
      .from(settlement)
      .where(inArray(settlement.id, drafts))
      .orderBy(asc(settlement.id))
      .for("update");
  const before = await lockAdjustment(tx, id);
  if (!before) return undefined;
  if (before.voidedAt)
    throw new Problem(409, "adjustment-void", "Conflict", "A voided adjustment doesn't change");
  await assertNotSettled(tx, { adjustmentId: id }, "This adjustment can't change");
  const next: Partial<PayAdjustmentRow> = {};
  const changed: string[] = [];
  if (patch.amount !== undefined && c(patch.amount) !== c(before.amount)) {
    next.amount = amountColumn(patch.amount);
    changed.push("amount");
  }
  for (const key of ["occurredOn", "note", "reference", "settlementId", "documentId"] as const) {
    const v = patch[key];
    if (v !== undefined && v !== before[key]) {
      (next as Record<string, unknown>)[key] = v;
      changed.push(key);
    }
  }
  if (patch.waiveDocuments !== undefined && patch.waiveDocuments !== before.documentsWaivedReason) {
    next.documentsWaivedReason = patch.waiveDocuments;
    changed.push("documentsWaivedReason");
  }
  if (!changed.length) return before;
  if (["amount", "note", "occurredOn"].some((f) => changed.includes(f))) await assertNoBonus(tx, id);
  await checkAdjustmentLinks(tx, { ...before, ...next } as PayAdjustmentRow);
  const [row] = (await tx.update(payAdjustment).set(next).where(eq(payAdjustment.id, id)).returning()) as [
    PayAdjustmentRow,
  ];
  adjustmentEvent(tx, actor, "updated", row, { changed });
  return row;
}

// undoing: the bonus approval it pays is being taken back too.
export async function voidAdjustment(tx: Tx, actor: SignedIn, id: string, reason: string, undoing = false) {
  const before = await lockAdjustment(tx, id);
  if (!before) return undefined;
  if (before.voidedAt)
    throw new Problem(409, "adjustment-void", "Conflict", "This adjustment is voided already");
  await assertNotSettled(tx, { adjustmentId: id }, "This adjustment can't be voided");
  if (!undoing) await assertNoBonus(tx, id);
  const [row] = (await tx
    .update(payAdjustment)
    .set({ voidedAt: new Date(), voidedBy: actor.principalId, voidReason: reason })
    .where(eq(payAdjustment.id, id))
    .returning()) as [PayAdjustmentRow];
  adjustmentEvent(tx, actor, "updated", row, { changed: ["voided"], reason });
  return row;
}

export async function findAdjustment(db: Pick<Tx, "select">, id: string) {
  const [row] = await db.select().from(payAdjustment).where(eq(payAdjustment.id, id));
  return row;
}

// The approved statement each adjustment is on.
export async function statementsOfAdjustments(db: Pick<Tx, "select">, ids: string[]) {
  if (!ids.length) return new Map<string, { id: string; number: string | null }>();
  const rows = await db
    .select({
      adjustmentId: settlementLine.adjustmentId,
      id: settlement.id,
      number: settlement.settlementNumber,
    })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(and(inArray(settlementLine.adjustmentId, ids), isNotNull(settlement.approvedAt)));
  return new Map(rows.map((r) => [r.adjustmentId as string, { id: r.id, number: r.number }]));
}

export async function listAdjustments(
  db: Pick<Tx, "select">,
  q: Paging & { after?: string | undefined; driverId?: string | undefined; open?: boolean | undefined },
) {
  const filters = and(
    q.driverId ? eq(payAdjustment.driverId, q.driverId) : undefined,
    q.open
      ? and(
          isNull(payAdjustment.voidedAt),
          sql`not exists (select 1 from ${settlementLine} l join ${settlement} st on st.id = l.settlement_id
                where l.adjustment_id = ${payAdjustment}.id and st.approved_at is not null)`,
        )
      : undefined,
  );
  const rows = await db
    .select()
    .from(payAdjustment)
    .where(and(filters, q.after ? lt(payAdjustment.id, q.after) : undefined))
    .orderBy(desc(payAdjustment.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, payAdjustment, filters) };
}

// ---------------------------------------------------------------------------
// Recurring deductions (ST12)

export type DeductionInput = {
  driverId: string;
  kind: PayDeductionKind;
  description?: string | null | undefined;
  amount: number;
  frequency: PayDeductionFrequency;
  totalAmount?: number | null | undefined;
  startingPaid?: number | undefined;
  startsOn: string;
  endsOn?: string | null | undefined;
  leaseReference?: string | null | undefined;
  escrowAccountId?: string | null | undefined;
};

const deductionEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  row: PayDeductionRow,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${PAY_DEDUCTION_KIND}.${type}`,
    entityKind: PAY_DEDUCTION_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, driverId: row.driverId },
  });

async function checkDeduction(
  tx: Tx,
  row: {
    driverId: string;
    kind: PayDeductionKind;
    escrowAccountId: string | null;
    startsOn: string;
    endsOn: string | null;
  },
) {
  const [d] = await tx.select({ id: driver.id }).from(driver).where(eq(driver.id, row.driverId));
  if (!d) throw badInput("No such driver", "driverId");
  if (row.endsOn && row.endsOn < row.startsOn) throw badInput("endsOn is before startsOn", "endsOn");
  if (row.kind === "escrow_deposit") {
    if (!row.escrowAccountId)
      throw badInput("An escrow deposit names its escrowAccountId", "escrowAccountId");
    const [a] = await tx.select().from(escrowAccount).where(eq(escrowAccount.id, row.escrowAccountId));
    if (!a || a.driverId !== row.driverId)
      throw badInput("No such escrow account for this driver", "escrowAccountId");
    if (a.closedOn) throw escrowClosed();
  } else if (row.escrowAccountId) {
    throw badInput("Only an escrow deposit names an escrow account", "escrowAccountId");
  }
}

export async function createDeduction(tx: Tx, actor: SignedIn, input: DeductionInput) {
  const values = {
    driverId: input.driverId,
    kind: input.kind,
    description: input.description ?? null,
    amount: amountColumn(input.amount),
    frequency: input.frequency,
    totalAmount: input.totalAmount == null ? null : amountColumn(input.totalAmount),
    startingPaid: amountColumn(input.startingPaid ?? 0),
    startsOn: input.startsOn,
    endsOn: input.endsOn ?? null,
    leaseReference: input.leaseReference ?? null,
    escrowAccountId: input.escrowAccountId ?? null,
    createdBy: actor.principalId,
  };
  await checkDeduction(tx, values);
  const [row] = (await tx.insert(payDeduction).values(values).returning()) as [PayDeductionRow];
  deductionEvent(tx, actor, "created", row, {});
  return row;
}

export type DeductionPatch = {
  [K in "description" | "amount" | "frequency" | "totalAmount" | "startsOn" | "endsOn" | "leaseReference"]?:
    | DeductionInput[K]
    | undefined;
} & { archived?: boolean | undefined };

export async function updateDeduction(tx: Tx, actor: SignedIn, id: string, patch: DeductionPatch) {
  const [before] = await tx.select().from(payDeduction).where(eq(payDeduction.id, id)).for("update");
  if (!before) return undefined;
  const next: Partial<PayDeductionRow> = {};
  const changed: string[] = [];
  const money = (k: "amount" | "totalAmount") => {
    const v = patch[k];
    if (v === undefined) return;
    const col = v === null ? null : amountColumn(v);
    if (col === before[k] || (col !== null && before[k] !== null && c(col) === c(before[k] as string)))
      return;
    (next as Record<string, unknown>)[k] = col;
    changed.push(k);
  };
  money("amount");
  money("totalAmount");
  for (const key of ["description", "frequency", "startsOn", "endsOn", "leaseReference"] as const) {
    const v = patch[key];
    if (v !== undefined && v !== before[key]) {
      (next as Record<string, unknown>)[key] = v;
      changed.push(key);
    }
  }
  if (patch.archived !== undefined && patch.archived !== (before.archivedAt !== null)) {
    next.archivedAt = patch.archived ? new Date() : null;
    changed.push("archived");
  }
  if (!changed.length) return before;
  await checkDeduction(tx, { ...before, ...next } as PayDeductionRow);
  const [row] = (await tx.update(payDeduction).set(next).where(eq(payDeduction.id, id)).returning()) as [
    PayDeductionRow,
  ];
  deductionEvent(tx, actor, "updated", row, { changed });
  return row;
}

// What each deduction has taken on approved statements, and what is left.
export async function deductionBalances(db: Pick<Tx, "select">, rows: PayDeductionRow[]) {
  const ids = rows.map((r) => r.id);
  const taken = ids.length
    ? await db
        .select({ id: settlementLine.deductionId, total: sql<string>`sum(-${settlementLine.amount})` })
        .from(settlementLine)
        .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
        .where(and(inArray(settlementLine.deductionId, ids), isNotNull(settlement.approvedAt)))
        .groupBy(settlementLine.deductionId)
    : [];
  return new Map(
    rows.map((r) => {
      const t = Number(taken.find((x) => x.id === r.id)?.total ?? 0);
      const paid = t + Number(r.startingPaid);
      return [
        r.id,
        {
          taken: Math.round(t * 100) / 100,
          remaining:
            r.totalAmount === null
              ? null
              : Math.max(0, Math.round((Number(r.totalAmount) - paid) * 100) / 100),
        },
      ];
    }),
  );
}

export async function listDeductions(db: Pick<Tx, "select">, driverId: string) {
  return db
    .select()
    .from(payDeduction)
    .where(eq(payDeduction.driverId, driverId))
    .orderBy(asc(payDeduction.createdAt));
}

// ---------------------------------------------------------------------------
// Escrow (ST13)

const escrowEvent = (
  tx: Tx,
  actor: SignedIn,
  type: "created" | "updated",
  row: EscrowAccountRow,
  payload: Record<string, unknown>,
) =>
  writeEvent(tx, {
    type: `${ESCROW_ACCOUNT_KIND}.${type}`,
    entityKind: ESCROW_ACCOUNT_KIND,
    entityId: row.id,
    actor,
    payload: { ...payload, driverId: row.driverId },
  });

// Deposits stop at the target, so a higher minimum could never be reached.
function checkEscrowAmounts(target: number | string | null, minimum: number | string | null) {
  if (target !== null && minimum !== null && c(minimum) > c(target))
    throw badInput("minimumAmount is more than targetAmount, where deposits stop", "minimumAmount");
}

export async function createEscrowAccount(
  tx: Tx,
  actor: SignedIn,
  input: {
    driverId: string;
    name: string;
    targetAmount?: number | null | undefined;
    minimumAmount?: number | null | undefined;
  },
) {
  const [d] = await tx.select({ id: driver.id }).from(driver).where(eq(driver.id, input.driverId));
  if (!d) throw badInput("No such driver", "driverId");
  checkEscrowAmounts(input.targetAmount ?? null, input.minimumAmount ?? null);
  try {
    const [row] = (await tx
      .insert(escrowAccount)
      .values({
        driverId: input.driverId,
        name: input.name,
        targetAmount: input.targetAmount == null ? null : amountColumn(input.targetAmount),
        minimumAmount: input.minimumAmount == null ? null : amountColumn(input.minimumAmount),
        createdBy: actor.principalId,
      })
      .returning()) as [EscrowAccountRow];
    escrowEvent(tx, actor, "created", row, {});
    return row;
  } catch (err) {
    if (pgErrorOf(err)?.code === UNIQUE_VIOLATION)
      throw new Problem(409, "name-taken", "Conflict", "This driver has an escrow account by that name");
    throw err;
  }
}

export async function updateEscrowAccount(
  tx: Tx,
  actor: SignedIn,
  id: string,
  patch: {
    name?: string | undefined;
    targetAmount?: number | null | undefined;
    minimumAmount?: number | null | undefined;
    closedOn?: string | null | undefined;
  },
) {
  const [before] = await tx.select().from(escrowAccount).where(eq(escrowAccount.id, id)).for("update");
  if (!before) return undefined;
  const next: Partial<EscrowAccountRow> = {};
  const changed: string[] = [];
  if (patch.name !== undefined && patch.name !== before.name) {
    next.name = patch.name;
    changed.push("name");
  }
  for (const k of ["targetAmount", "minimumAmount"] as const) {
    const v = patch[k];
    if (v === undefined) continue;
    const col = v === null ? null : amountColumn(v);
    if (col === before[k]) continue;
    next[k] = col;
    changed.push(k);
  }
  if (next.targetAmount !== undefined || next.minimumAmount !== undefined) {
    const after = { ...before, ...next };
    checkEscrowAmounts(after.targetAmount, after.minimumAmount);
  }
  if (patch.closedOn !== undefined && patch.closedOn !== before.closedOn) {
    if (patch.closedOn !== null) {
      const [feeding] = await tx
        .select({ id: payDeduction.id })
        .from(payDeduction)
        .where(
          and(
            eq(payDeduction.escrowAccountId, id),
            isNull(payDeduction.archivedAt),
            or(isNull(payDeduction.endsOn), gte(payDeduction.endsOn, patch.closedOn)),
          ),
        )
        .limit(1);
      if (feeding) {
        throw new Problem(
          409,
          "escrow-in-use",
          "Conflict",
          "An escrow deposit deduction still pays into this account: end or archive it first",
          { deductionId: feeding.id },
        );
      }
      const [b] = await escrowBalances(tx, [before.driverId]).then((all) => all.filter((a) => a.id === id));
      if (b && Number(b.balance) !== 0) {
        throw new Problem(
          409,
          "escrow-balance",
          "Conflict",
          "Pay out the balance (an escrow withdrawal) before closing the account",
        );
      }
    }
    next.closedOn = patch.closedOn;
    changed.push("closedOn");
  }
  if (!changed.length) return before;
  const [row] = (await tx.update(escrowAccount).set(next).where(eq(escrowAccount.id, id)).returning()) as [
    EscrowAccountRow,
  ];
  escrowEvent(tx, actor, "updated", row, { changed });
  return row;
}

// Interest the fleet pays on the fund (376.12(k), at least quarterly), or a
// balance held before OllieFMS kept the account.
export async function postEscrowEntry(
  tx: Tx,
  actor: SignedIn,
  accountId: string,
  input: {
    kind: "interest" | "opening";
    amount: number;
    occurredOn: string;
    note?: string | null | undefined;
  },
) {
  const [a] = await tx.select().from(escrowAccount).where(eq(escrowAccount.id, accountId)).for("update");
  if (!a) return undefined;
  if (a.closedOn) throw new Problem(409, "escrow-closed", "Conflict", "This escrow account is closed");
  if (input.amount <= 0) throw badInput("amount must be more than 0", "amount");
  const [entry] = (await tx
    .insert(escrowEntry)
    .values({
      accountId,
      kind: input.kind,
      amount: amountColumn(input.amount),
      occurredOn: input.occurredOn,
      note: input.note ?? null,
      createdBy: actor.principalId,
    })
    .returning()) as [EscrowEntryRow];
  escrowEvent(tx, actor, "updated", a, {
    changed: ["entries"],
    entryId: entry.id,
    kind: input.kind,
    amount: input.amount,
  });
  return entry;
}

export async function escrowEntriesOf(db: Pick<Tx, "select">, accountId: string) {
  return db
    .select()
    .from(escrowEntry)
    .where(eq(escrowEntry.accountId, accountId))
    .orderBy(asc(escrowEntry.occurredOn), asc(escrowEntry.id));
}

export async function findEscrowAccount(db: Pick<Tx, "select">, id: string) {
  const [row] = await db.select().from(escrowAccount).where(eq(escrowAccount.id, id));
  return row;
}

// Statement numbers' lookup for notifications and scans.
