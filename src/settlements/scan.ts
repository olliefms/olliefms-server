import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import {
  driver,
  escrowAccount,
  escrowEntry,
  getTenantSetting,
  setTenantSetting,
  settlement,
  terminal,
} from "../db/schema/index.js";
import { raiseFromJob } from "../notifications/raise.js";
import { dayIn } from "./compute.js";
import { addDays } from "./schedule.js";
import { ESCROW_ACCOUNT_KIND, SETTLEMENT_KIND } from "./store.js";

// The daily settlement notices, riding the hourly compliance scan once a
// local day (the default terminal's zone), from the scan's hour on:
// - settlement.pay_due (ST14): an approved, unpaid statement of an
//   owner-operator or lease-purchase driver, from PAY_DUE_NOTICE_DAYS before
//   its pay date. Federal leasing rules give 15 days from the paperwork.
// - escrow.interest_due (ST13): an open escrow account holding money with no
//   interest posted in the quarter just ended, once a quarter.
// - escrow.return_due (ST13): an escrow account still holding money once its
//   driver is terminated; due back 45 days after.
// Each is raised once (its dedupe key names the statement, the quarter or
// the termination).

const SCAN_KEY = "settlements_scan";
export const PAY_DUE_NOTICE_DAYS = 3;
export const ESCROW_RETURN_DAYS = 45;
const LEASED = ["owner_operator", "lease_purchase"];

const quarterOf = (day: string) => {
  const y = Number(day.slice(0, 4));
  const q = Math.floor((Number(day.slice(5, 7)) - 1) / 3);
  return { y, q };
};
const quarterStart = (y: number, q: number) => `${y}-${String(q * 3 + 1).padStart(2, "0")}-01`;

export async function scanSettlements(db: Db, now = new Date(), fromHour = 6): Promise<number> {
  const [home] = await db
    .select({ tz: terminal.timezone })
    .from(terminal)
    .where(eq(terminal.isDefault, true));
  const zone = home?.tz ?? "UTC";
  const hour = Number(
    new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "2-digit", hourCycle: "h23" }).format(now),
  );
  const today = dayIn(now, zone);
  if (hour < fromHour) return 0;
  if ((await getTenantSetting<string>(db, SCAN_KEY)) === today) return 0;
  let raised = 0;

  const due = await db
    .select({
      id: settlement.id,
      number: settlement.settlementNumber,
      payDate: settlement.payDate,
      netPay: settlement.netPay,
      driverName: driver.name,
    })
    .from(settlement)
    .innerJoin(driver, eq(driver.id, settlement.driverId))
    .where(
      and(
        isNotNull(settlement.approvedAt),
        isNull(settlement.paidAt),
        inArray(driver.classification, LEASED),
        sql`${settlement.payDate} <= ${addDays(today, PAY_DUE_NOTICE_DAYS)}::date`,
      ),
    );
  for (const s of due) {
    await raiseFromJob(db, {
      type: "settlement.pay_due",
      entity: { kind: SETTLEMENT_KIND, id: s.id },
      data: { number: s.number, dueOn: s.payDate, netPay: Number(s.netPay), driverName: s.driverName },
      target: { kind: "holders" },
      key: `settlement.pay_due:${s.id}`,
    });
    raised++;
  }

  const accounts = await db
    .select({
      id: escrowAccount.id,
      name: escrowAccount.name,
      createdAt: escrowAccount.createdAt,
      driverName: driver.name,
      terminatedOn: driver.terminatedOn,
      balance: sql<string>`coalesce((select sum(e.amount) from ${escrowEntry} e where e.account_id = ${escrowAccount}.id), 0)`,
      lastInterest: sql<
        string | null
      >`(select max(e.occurred_on)::text from ${escrowEntry} e where e.account_id = ${escrowAccount}.id and e.kind = 'interest')`,
    })
    .from(escrowAccount)
    .innerJoin(driver, eq(driver.id, escrowAccount.driverId))
    .where(isNull(escrowAccount.closedOn));
  const { y, q } = quarterOf(today);
  const thisQuarter = quarterStart(y, q);
  const lastQuarter = q === 0 ? quarterStart(y - 1, 3) : quarterStart(y, q - 1);
  for (const a of accounts) {
    const balance = Number(a.balance);
    if (balance <= 0) continue;
    if (a.terminatedOn && a.terminatedOn <= today) {
      await raiseFromJob(db, {
        type: "escrow.return_due",
        entity: { kind: ESCROW_ACCOUNT_KIND, id: a.id },
        data: {
          accountName: a.name,
          driverName: a.driverName,
          balance,
          dueOn: addDays(a.terminatedOn, ESCROW_RETURN_DAYS),
        },
        target: { kind: "holders" },
        key: `escrow.return_due:${a.id}:${a.terminatedOn}`,
      });
      raised++;
      continue;
    }
    // Held through the quarter just ended, and no interest posted in it.
    const opened = dayIn(a.createdAt, zone);
    if (opened >= thisQuarter) continue;
    if (a.lastInterest && a.lastInterest >= lastQuarter) continue;
    await raiseFromJob(db, {
      type: "escrow.interest_due",
      entity: { kind: ESCROW_ACCOUNT_KIND, id: a.id },
      data: { accountName: a.name, driverName: a.driverName, balance, since: a.lastInterest ?? opened },
      target: { kind: "holders" },
      key: `escrow.interest_due:${a.id}:${thisQuarter}`,
    });
    raised++;
  }

  await setTenantSetting(db, SCAN_KEY, today);
  return raised;
}
