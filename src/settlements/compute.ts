import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import {
  bonusAward,
  bonusProgram,
  driver,
  EARNING_ADJUSTMENTS,
  escrowAccount,
  escrowEntry,
  expense,
  getTenantSetting,
  OPTIONAL_DEDUCTIONS,
  type PayAdjustmentKind,
  type PayDeductionKind,
  payAdjustment,
  payDeduction,
  type SettlementLineKind,
  settlement,
  settlementHold,
  settlementLine,
  terminal,
  trip,
} from "../db/schema/index.js";
import { payEffectOf } from "../expenses/store.js";
import { fleetZone } from "../fleet/common.js";
import { type MinimumPayWorked, minimumPayOf, type OwnTrip } from "../minimumPay/statement.js";
import { FROM_PAY, type PerDiemWorked, perDiemOf } from "../perDiem/statement.js";
import { type DriverPayView, loadRevenueOf, payOf } from "../policy/trips.js";
import { findTrips, percentPaid } from "../trips/store.js";
import { isPayFrequency, type PaySchedule, periodOf } from "./schedule.js";

// What a statement counts (ST6, ST10): everything payable for its driver (and
// the hired drivers who settle through them, ST7) dated on or before its
// period's end and on no approved statement, less what the office held over.
// A draft shows this live; approval stores it as the statement's lines.

type Db = Pick<Tx, "select">;

export type DraftLine = {
  kind: SettlementLineKind;
  driverId: string;
  occurredOn: string;
  description: string;
  // Signed; null for a trip whose pay can't be worked out yet.
  amount: number | null;
  // The key holds use: trip:<trip>:<driver>, expense:<id>, adjustment:<id>,
  // deduction:<id>, carried:<settlement>, per_diem:<driver>. Empty: it can't be held.
  itemKey: string;
  tripId: string | null;
  expenseId: string | null;
  adjustmentId: string | null;
  deductionId: string | null;
  carriedFromId: string | null;
  // Optional deductions (ST10): the amount due, of which `amount` was taken.
  due?: number;
  detail: Record<string, unknown> | null;
};

export type Worked = {
  lines: DraftLine[];
  // Items held over to the next statement.
  held: DraftLine[];
  // Optional deductions (ST10) the pay left couldn't cover at all.
  skipped: DraftLine[];
  earnings: number;
  deductions: number;
  netPay: number;
  carriedOut: number;
  // Trips whose pay can't be worked out yet: approval waits for them.
  incomplete: string[];
  // Null: nothing of per diem on it.
  perDiem: PerDiemWorked | null;
  // Null: no minimum is guaranteed.
  minimumPay: MinimumPayWorked | null;
};

const c = (n: number) => Math.round(n * 100);
const money = (centsValue: number) => centsValue / 100;

// The calendar day of an instant in a time zone.
export const dayIn = (at: Date, zone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(at);

// The time zone a driver's pay days are counted in: their terminal's, else
// the company's (fleetZone).
export async function payZoneOf(db: Db, driverId: string): Promise<string> {
  const [row] = await db
    .select({ tz: terminal.timezone })
    .from(driver)
    .leftJoin(terminal, eq(terminal.id, driver.terminalId))
    .where(eq(driver.id, driverId));
  if (row?.tz) return row.tz;
  return fleetZone(db);
}

export const PAY_SCHEDULE_SETTING = "settlements.pay_schedule";
export async function tenantPaySchedule(db: Pick<Tx, "select">): Promise<PaySchedule | null> {
  return getTenantSetting<PaySchedule>(db, PAY_SCHEDULE_SETTING);
}

// The schedule a driver is paid on: their terminal's, else the tenant's.
export async function scheduleOf(db: Pick<Tx, "select">, driverId: string): Promise<PaySchedule | null> {
  const [row] = await db
    .select({
      frequency: terminal.payFrequency,
      anchor: terminal.payPeriodAnchor,
      offset: terminal.payDayOffsetDays,
    })
    .from(driver)
    .leftJoin(terminal, eq(terminal.id, driver.terminalId))
    .where(eq(driver.id, driverId));
  if (row?.frequency && isPayFrequency(row.frequency))
    return { frequency: row.frequency, anchor: row.anchor, payDayOffsetDays: row.offset ?? 0 };
  return tenantPaySchedule(db);
}

// The statement's driver and the hired drivers who settle through them.
export async function payeesOf(db: Db, driverId: string): Promise<Array<{ id: string; name: string }>> {
  return db
    .select({ id: driver.id, name: driver.name })
    .from(driver)
    .where(or(eq(driver.id, driverId), eq(driver.settlesThroughDriverId, driverId)))
    .orderBy(sql`${driver.id} = ${driverId} desc`, driver.name);
}

const ADJUSTMENT_LABEL: Record<PayAdjustmentKind, string> = {
  bonus: "Bonus",
  other_earning: "Other pay",
  escrow_withdrawal: "Escrow withdrawal",
  advance: "Advance",
  chargeback: "Chargeback",
  other_deduction: "Deduction",
};
const DEDUCTION_LABEL: Record<PayDeductionKind, string> = {
  insurance: "Insurance",
  eld: "ELD",
  truck_lease: "Truck lease",
  trailer_rent: "Trailer rent",
  plates_permits: "Plates and permits",
  loan: "Loan",
  escrow_deposit: "Escrow deposit",
  other: "Deduction",
};

// What a trip's pay is worked out from, in a few words: "Mileage (23 Empty,
// 437 Loaded)". Every statement line is short; the rest is in its detail.
export function basisOf(pay: DriverPayView): string {
  const n = (x: number) => x.toLocaleString("en-US");
  const rates = pay.wagePercent === null ? "" : `, ${pay.wagePercent}% rates`;
  if (pay.method === "per_mile") {
    const { loaded, deadhead } = pay;
    const miles = [
      ...(deadhead.miles ? [`${n(deadhead.miles)} Empty`] : []),
      // A cancelled trip pays none of its loaded miles.
      ...(loaded.miles && loaded.amount !== 0 ? [`${n(loaded.miles)} Loaded`] : []),
    ];
    return `Mileage${miles.length ? ` (${miles.join(", ")})` : ""}${rates}`;
  }
  if (pay.method === "percent") {
    // The number only when fuel surcharge and accessorials pay the same.
    const { revenuePercent, fuelSurchargePercent, accessorialPercent } = pay.rates;
    const all = [revenuePercent, fuelSurchargePercent, accessorialPercent].map((r) => r.value);
    const percent = all[0] ?? null;
    const same = percent !== null && all.every((v) => v === null || v === percent);
    return `${same ? `${n(percent)}%` : "Percent"} of Revenue${rates}`;
  }
  if (pay.method === "hourly") {
    const { hours } = pay.hourly;
    return `${hours === null ? "Hourly" : `${n(hours)} Hour${hours === 1 ? "" : "s"}`}${rates}`;
  }
  return `Flat Rate${rates}`;
}

const blank = {
  tripId: null,
  expenseId: null,
  adjustmentId: null,
  deductionId: null,
  carriedFromId: null,
  detail: null,
} as const;

// The deduction's amount taken on approved statements so far.
async function takenSoFar(db: Db, deductionIds: string[]) {
  if (!deductionIds.length) return new Map<string, { total: number; months: string[] }>();
  const rows = await db
    .select({
      id: settlementLine.deductionId,
      amount: settlementLine.amount,
      periodEnd: settlement.periodEnd,
    })
    .from(settlementLine)
    .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
    .where(and(inArray(settlementLine.deductionId, deductionIds), isNotNull(settlement.approvedAt)));
  const out = new Map<string, { total: number; months: string[] }>();
  for (const r of rows) {
    const e = out.get(r.id as string) ?? { total: 0, months: [] };
    e.total += -c(Number(r.amount));
    e.months.push(r.periodEnd.slice(0, 7));
    out.set(r.id as string, e);
  }
  return out;
}

// How much more each of these drivers' escrow accounts with a target takes, in
// cents, before this statement's own moves (one with no target is left out),
// and the accounts of drivers who leave by the period's end: their fund is due
// back, so nothing more goes in.
async function escrowRoom(db: Db, driverIds: string[], periodEnd: string) {
  const rows = await db
    .select({
      id: escrowAccount.id,
      target: escrowAccount.targetAmount,
      terminatedOn: driver.terminatedOn,
      balance: sql<string>`coalesce((select sum(e.amount) from ${escrowEntry} e where e.account_id = ${escrowAccount}.id), 0)`,
    })
    .from(escrowAccount)
    .innerJoin(driver, eq(driver.id, escrowAccount.driverId))
    .where(inArray(escrowAccount.driverId, driverIds));
  return {
    room: new Map(
      rows.flatMap((r) =>
        r.target === null ? [] : [[r.id, c(Number(r.target)) - c(Number(r.balance))] as const],
      ),
    ),
    leaving: new Set(rows.filter((r) => r.terminatedOn && r.terminatedOn <= periodEnd).map((r) => r.id)),
  };
}

export type StatementFrame = { id: string; driverId: string; periodStart: string; periodEnd: string } & {
  minimumPayDaysMissed?: string | null;
};

export async function workOut(db: Db, s: StatementFrame): Promise<Worked> {
  const payees = await payeesOf(db, s.driverId);
  const ids = payees.map((p) => p.id);
  const nameOf = (id: string) => payees.find((p) => p.id === id)?.name ?? "";
  const team = ids.length > 1;
  const zone = await payZoneOf(db, s.driverId);
  const holds = new Set(
    (
      await db
        .select({ key: settlementHold.itemKey })
        .from(settlementHold)
        .where(eq(settlementHold.settlementId, s.id))
    ).map((h) => h.key),
  );
  const all: DraftLine[] = [];

  // Trips: completed, or cancelled after dispatch, by the day they ended.
  const tripRows = await db
    .select({
      id: trip.id,
      driverId: trip.driverId,
      coDriverId: trip.coDriverId,
      deliveredAt: trip.deliveredAt,
      completedAt: trip.completedAt,
      cancelledAt: trip.cancelledAt,
    })
    .from(trip)
    .where(
      and(
        or(inArray(trip.driverId, ids), inArray(trip.coDriverId, ids)),
        or(isNotNull(trip.completedAt), and(isNotNull(trip.cancelledAt), isNotNull(trip.dispatchedAt))),
      ),
    );
  const settled = new Map(
    tripRows.length
      ? (
          await db
            .select({
              tripId: settlementLine.tripId,
              driverId: settlementLine.driverId,
              detail: settlementLine.detail,
            })
            .from(settlementLine)
            .innerJoin(settlement, eq(settlement.id, settlementLine.settlementId))
            .where(
              and(
                inArray(
                  settlementLine.tripId,
                  tripRows.map((t) => t.id),
                ),
                isNotNull(settlement.approvedAt),
              ),
            )
        ).map((r) => [`${r.tripId}:${r.driverId}`, percentPaid(r.detail)] as const)
      : [],
  );
  const due: Array<{ tripId: string; driverId: string; on: string }> = [];
  for (const t of tripRows) {
    const ended = t.cancelledAt ?? t.deliveredAt ?? t.completedAt;
    if (!ended) continue;
    const on = dayIn(ended, zone);
    if (on > s.periodEnd) continue;
    for (const d of [t.driverId, t.coDriverId]) {
      if (d && ids.includes(d) && !settled.has(`${t.id}:${d}`)) due.push({ tripId: t.id, driverId: d, on });
    }
  }
  const ownTrips: OwnTrip[] = [];
  const trips = await findTrips(db, [...new Set(due.map((d) => d.tripId))]);
  for (const d of due) {
    const record = trips.find((t) => t.id === d.tripId);
    const crew = record?.drivers.find((x) => x.id === d.driverId);
    if (!record || !crew) continue;
    const pay: DriverPayView = payOf(record, crew);
    if (d.driverId === s.driverId && !holds.has(`trip:${d.tripId}:${d.driverId}`))
      ownTrips.push({
        tripId: d.tripId,
        tripNumber: record.tripNumber,
        on: d.on,
        cancelled: record.cancelledAt !== null,
        // At the full rates: what per diem lowered them by is not work missing.
        pay: pay.wagePercent === null ? pay : payOf(record, { ...crew, wagePercent: null }),
      });
    const what = record.cancelledAt ? `Trip ${record.tripNumber} (cancelled)` : `Trip ${record.tripNumber}`;
    all.push({
      ...blank,
      kind: "trip_pay",
      driverId: d.driverId,
      occurredOn: d.on,
      description: `${what}, ${basisOf(pay)}${team ? `, ${nameOf(d.driverId)}` : ""}`,
      amount: pay.total,
      itemKey: `trip:${d.tripId}:${d.driverId}`,
      tripId: d.tripId,
      // The rated freight bill behind percent pay goes on the statement (ST15).
      detail: (pay.method === "percent"
        ? { ...pay, loadRevenue: loadRevenueOf(record) }
        : pay) as unknown as Record<string, unknown>,
    });
  }

  // Expenses with a pay effect (reimbursed or deducted).
  const expenses = await db
    .select()
    .from(expense)
    .where(
      and(
        inArray(expense.driverId, ids),
        isNull(expense.voidedAt),
        isNotNull(expense.decision),
        lte(expense.incurredOn, s.periodEnd),
        sql`not exists (select 1 from ${settlementLine} l join ${settlement} st on st.id = l.settlement_id
          where l.expense_id = ${expense}.id and st.approved_at is not null)`,
      ),
    );
  for (const e of expenses) {
    const effect = payEffectOf(e);
    if (!effect) continue;
    const reimburse = effect.kind === "reimburse";
    all.push({
      ...blank,
      kind: reimburse ? "reimbursement" : "expense_deduction",
      driverId: e.driverId as string,
      occurredOn: e.incurredOn,
      description: `${e.category[0]?.toUpperCase()}${e.category.slice(1)}${e.vendor ? `, ${e.vendor}` : ""} (${reimburse ? "reimbursed" : "charged back"})${team ? `, ${nameOf(e.driverId as string)}` : ""}`,
      amount: reimburse ? effect.amount : -effect.amount,
      itemKey: `expense:${e.id}`,
      expenseId: e.id,
    });
  }

  // One-off adjustments: those put on this draft, and the rest up to the end.
  const adjustments = await db
    .select()
    .from(payAdjustment)
    .where(
      and(
        inArray(payAdjustment.driverId, ids),
        isNull(payAdjustment.voidedAt),
        or(
          eq(payAdjustment.settlementId, s.id),
          and(isNull(payAdjustment.settlementId), lte(payAdjustment.occurredOn, s.periodEnd)),
        ),
        sql`not exists (select 1 from ${settlementLine} l join ${settlement} st on st.id = l.settlement_id
          where l.adjustment_id = ${payAdjustment}.id and st.approved_at is not null)`,
      ),
    );
  // The bonus each one pays, and how it was worked out.
  const bonuses = adjustments.some((a) => a.kind === "bonus")
    ? await db
        .select({
          adjustmentId: bonusAward.adjustmentId,
          awardId: bonusAward.id,
          programId: bonusAward.programId,
          name: bonusProgram.name,
          category: bonusProgram.category,
          from: bonusAward.fromDay,
          to: bonusAward.toDay,
          reason: bonusAward.reason,
          result: bonusAward.result,
        })
        .from(bonusAward)
        .innerJoin(bonusProgram, eq(bonusProgram.id, bonusAward.programId))
        .where(
          inArray(
            bonusAward.adjustmentId,
            adjustments.map((a) => a.id),
          ),
        )
    : [];
  for (const a of adjustments) {
    const { adjustmentId: _, ...bonus } = bonuses.find((b) => b.adjustmentId === a.id) ?? {
      adjustmentId: null,
    };
    const earning = EARNING_ADJUSTMENTS.includes(a.kind);
    all.push({
      ...blank,
      kind: "adjustment",
      driverId: a.driverId,
      occurredOn: a.occurredOn,
      // "Safety bonus, March 2027" says it is a bonus already.
      description: `${a.kind === "bonus" && /bonus/i.test(a.note) ? "" : `${ADJUSTMENT_LABEL[a.kind]}: `}${a.note}${a.reference ? ` (${a.reference})` : ""}`,
      amount: earning ? Number(a.amount) : -Number(a.amount),
      itemKey: `adjustment:${a.id}`,
      adjustmentId: a.id,
      detail: {
        adjustmentKind: a.kind,
        correctsSettlementId: a.correctsSettlementId,
        escrowAccountId: a.escrowAccountId,
        ...("awardId" in bonus ? { bonus } : {}),
      },
    });
  }

  // Balances earlier approved statements could not pay (ST10): every one not
  // yet taken (one may have been held over), the payees' own included, so a
  // driver who now settles through an owner still repays what they owed.
  const carried = await db
    .select({
      id: settlement.id,
      driverId: settlement.driverId,
      number: settlement.settlementNumber,
      carriedOut: settlement.carriedOut,
    })
    .from(settlement)
    .where(
      and(
        inArray(settlement.driverId, ids),
        isNotNull(settlement.approvedAt),
        sql`${settlement.carriedOut} > 0`,
        sql`not exists (select 1 from ${settlementLine} l where l.carried_from_id = ${settlement}.id)`,
      ),
    )
    .orderBy(asc(settlement.periodEnd), asc(settlement.id));
  for (const from of carried) {
    all.push({
      ...blank,
      kind: "carried_balance",
      driverId: from.driverId,
      occurredOn: s.periodStart,
      description: `Balance from statement ${from.number}`,
      amount: -Number(from.carriedOut),
      itemKey: `carried:${from.id}`,
      carriedFromId: from.id,
    });
  }

  // Recurring deductions due this statement (ST12).
  const deductions = await db
    .select()
    .from(payDeduction)
    .where(
      and(
        inArray(payDeduction.driverId, ids),
        isNull(payDeduction.archivedAt),
        lte(payDeduction.startsOn, s.periodEnd),
        or(isNull(payDeduction.endsOn), sql`${payDeduction.endsOn} >= ${s.periodStart}`),
      ),
    )
    .orderBy(payDeduction.createdAt);
  const taken = await takenSoFar(
    db,
    deductions.map((d) => d.id),
  );
  // Deposits fill an escrow account up to its target and stop. What this
  // statement pays out makes room on the next one: taking it straight back
  // would leave the driver with nothing.
  const { room, leaving } = await escrowRoom(db, ids, s.periodEnd);
  for (const d of deductions) {
    const so = taken.get(d.id) ?? { total: 0, months: [] };
    if (d.frequency === "monthly" && so.months.includes(s.periodEnd.slice(0, 7))) continue;
    let owed = c(Number(d.amount));
    let remaining: number | null = null;
    if (d.totalAmount !== null) {
      remaining = c(Number(d.totalAmount)) - c(Number(d.startingPaid)) - so.total;
      if (remaining <= 0) continue;
      owed = Math.min(owed, remaining);
    }
    if (d.escrowAccountId && leaving.has(d.escrowAccountId)) continue;
    const space = d.escrowAccountId ? room.get(d.escrowAccountId) : undefined;
    if (d.escrowAccountId && space !== undefined) {
      if (space <= 0) continue;
      owed = Math.min(owed, space);
      if (!holds.has(`deduction:${d.id}`)) room.set(d.escrowAccountId, space - owed);
    }
    all.push({
      ...blank,
      kind: "deduction",
      driverId: d.driverId,
      occurredOn: s.periodEnd,
      description: `${DEDUCTION_LABEL[d.kind]}${d.description ? `: ${d.description}` : ""}`,
      amount: -money(owed),
      itemKey: `deduction:${d.id}`,
      deductionId: d.id,
      detail: {
        deductionKind: d.kind,
        optional: OPTIONAL_DEDUCTIONS.includes(d.kind),
        escrowAccountId: d.escrowAccountId,
        remainingBefore: remaining === null ? null : money(remaining),
      },
    });
  }

  const perDiem = await perDiemOf(db, s, {
    zone,
    trips: trips.filter((t) =>
      due.some(
        (d) => d.tripId === t.id && d.driverId === s.driverId && !holds.has(`trip:${d.tripId}:${d.driverId}`),
      ),
    ),
    settledTrips: new Map(
      tripRows.flatMap((t) => {
        const paid = settled.get(`${t.id}:${s.driverId}`);
        return paid === undefined ? [] : [[t.id, paid] as const];
      }),
    ),
    held: holds.has(`per_diem:${s.driverId}`),
    tripPay: new Map(
      all.flatMap((l) =>
        l.kind === "trip_pay" && l.tripId && l.driverId === s.driverId && !holds.has(l.itemKey)
          ? [[l.tripId, c(l.amount ?? 0)] as const]
          : [],
      ),
    ),
  });
  all.push(...perDiem.lines.map((l) => ({ ...blank, ...l, driverId: s.driverId })));

  // Their own pay beside trips. One that corrects another statement is that one's.
  const ownPay = (kind: PayAdjustmentKind) =>
    adjustments
      .filter(
        (a) =>
          a.kind === kind &&
          a.driverId === s.driverId &&
          a.correctsSettlementId === null &&
          !holds.has(`adjustment:${a.id}`),
      )
      .reduce((n, a) => n + c(Number(a.amount)), 0) / 100;
  const schedule = await scheduleOf(db, s.driverId);
  const minimumPay = await minimumPayOf(db, s, {
    zone,
    periodOf: (day) => {
      const p = schedule && periodOf(schedule, day);
      return p ? { first: p.start, last: p.end } : { first: s.periodStart, last: s.periodEnd };
    },
    trips: ownTrips,
    otherPay: ownPay("other_earning"),
    bonuses: ownPay("bonus"),
  });
  all.push(...minimumPay.lines.map((l) => ({ ...blank, ...l, driverId: s.driverId })));

  const held = all.filter((l) => holds.has(l.itemKey));
  const kept = all.filter((l) => !holds.has(l.itemKey));
  const rank = (l: DraftLine) =>
    // Pay, less what per diem takes from it, then what is added to it.
    l.kind === "trip_pay"
      ? 0
      : l.detail?.[FROM_PAY]
        ? 0.5
        : l.kind === "reimbursement"
          ? 1
          : (l.amount ?? 0) > 0
            ? 2
            : l.kind === "deduction" && l.detail?.optional
              ? 5
              : l.kind === "deduction"
                ? 4
                : 3;
  kept.sort((a, b) => rank(a) - rank(b) || a.occurredOn.localeCompare(b.occurredOn));

  // Required items are always taken; optional deductions only as far as the
  // pay left allows, and any shortfall is carried forward.
  let earnings = 0;
  let required = 0;
  const incomplete: string[] = [...perDiem.worked.withoutMiles, ...minimumPay.withoutMiles];
  for (const l of kept) {
    if (l.amount === null) {
      if (l.tripId) incomplete.push(l.tripId);
      continue;
    }
    if (l.kind === "deduction" && l.detail?.optional) continue;
    // Pay moved to the per diem line is no deduction: earnings stay the same.
    if (l.amount > 0 || l.detail?.[FROM_PAY]) earnings += c(l.amount);
    else required += -c(l.amount);
  }
  let left = earnings - required;
  let optional = 0;
  const lines: DraftLine[] = [];
  const skipped: DraftLine[] = [];
  for (const l of kept) {
    if (l.kind === "deduction" && l.detail?.optional) {
      const want = -c(l.amount as number);
      const take = Math.max(0, Math.min(want, left));
      left -= take;
      optional += take;
      if (take === 0) {
        skipped.push({ ...l, due: money(want), amount: 0 });
        continue;
      }
      lines.push({ ...l, due: money(want), amount: -money(take) });
      continue;
    }
    lines.push(l);
  }
  const deductionsTotal = required + optional;
  const net = earnings - deductionsTotal;
  return {
    lines,
    held,
    skipped,
    earnings: money(earnings),
    deductions: money(deductionsTotal),
    netPay: money(Math.max(0, net)),
    carriedOut: money(Math.max(0, -net)),
    incomplete: [...new Set(incomplete)],
    perDiem: perDiem.worked.method === "none" && !perDiem.worked.claims.length ? null : perDiem.worked,
    minimumPay: minimumPay.worked,
  };
}
