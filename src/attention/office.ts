import { and, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { review } from "../bonuses/results.js";
import type { Db } from "../db/client.js";
import {
  bankAccount,
  bankLine,
  bankMatch,
  bill,
  billPayment,
  billPaymentApplication,
  bonusAward,
  bonusProgram,
  customer,
  driver,
  facility,
  invoice,
  invoiceDelivery,
  ledgerAccount,
  paymentApplication,
  settlement,
  trailer,
  vendor,
} from "../db/schema/index.js";
import { listTips } from "../facilityTips/store.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { addDays } from "../settlements/schedule.js";
import { currentTenantId } from "../tenancy/context.js";
import { dayOver, daysBetween } from "./days.js";
import type { Candidate, Urgency } from "./kinds.js";
import type { Ctx } from "./store.js";

// What waits for the office beside the trucks: pay, bills, the bank, and what
// drivers entered that somebody should look at.

// The longest waiting first; past this many the count stops.
const MOST = 1000;

// Something to be done by a day.
const byDay = (day: string, today: string): Urgency =>
  day < today ? "now" : day === today ? "today" : "soon";

// ---- billing ----

// Issued and never sent, or only by an email that failed. Not one a factor is to get with
// its schedule, one for a customer who is sent none, or one that is due: that
// is listed as overdue or paid short.
export async function unsentInvoices({ db, today, zone }: Ctx): Promise<Candidate[]> {
  const rows = await db
    .select({
      id: invoice.id,
      number: invoice.invoiceNumber,
      invoicedOn: invoice.invoicedOn,
      dueOn: invoice.dueOn,
      total: invoice.total,
      balance: invoice.balance,
      customerId: customer.id,
      customerName: customer.name,
    })
    .from(invoice)
    .innerJoin(customer, eq(customer.id, invoice.customerId))
    .where(
      and(
        isNull(invoice.voidedAt),
        isNull(invoice.factorId),
        sql`${invoice.balance} > 0`,
        gte(invoice.dueOn, today),
        sql`${customer.invoiceDeliveryMethod} is distinct from 'none'`,
        sql`not exists (select 1 from ${invoiceDelivery} d
          where d.invoice_id = ${invoice}.id and d.status in ('queued', 'sent', 'recorded'))`,
        sql`not exists (select 1 from ${paymentApplication} pa
          where pa.invoice_id = ${invoice}.id and pa.reversed_at is null)`,
      ),
    )
    .orderBy(invoice.invoicedOn, invoice.id)
    .limit(MOST);
  return rows.map((r) => ({
    kind: "invoice_unsent",
    key: `invoice_unsent:${r.id}`,
    urgency: "today",
    dueAt: dayOver(r.invoicedOn, zone),
    subject: { type: "invoice", id: r.id, label: r.number },
    related: [{ type: "customer", id: r.customerId, label: r.customerName }],
    facts: {
      dueOn: r.dueOn,
      daysLeft: daysBetween(today, r.dueOn),
      amount: Number(r.total),
      balance: Number(r.balance),
    },
    reads: ["load"],
    fixes: ["invoices.send"],
  }));
}

// ---- driver pay ----

// Drafts to approve, whatever still keeps one from it, and approved statements
// whose day has come.
export async function statementsToSettle({ db, today, zone }: Ctx): Promise<Candidate[]> {
  const rows = await db
    .select({
      id: settlement.id,
      status: settlement.status,
      periodStart: settlement.periodStart,
      periodEnd: settlement.periodEnd,
      payDate: settlement.payDate,
      netPay: settlement.netPay,
      driverId: driver.id,
      driverName: driver.name,
    })
    .from(settlement)
    .innerJoin(driver, eq(driver.id, settlement.driverId))
    .where(
      sql`${settlement.status} = 'draft' or (${settlement.status} = 'approved' and ${settlement.payDate} <= ${today}::date)`,
    )
    .orderBy(settlement.payDate, settlement.id)
    .limit(MOST);
  return rows.map((s) => {
    const draft = s.status === "draft";
    return {
      kind: draft ? "settlement_to_approve" : "settlement_to_pay",
      key: `settlement:${s.id}`,
      urgency: byDay(s.payDate, today),
      dueAt: dayOver(s.payDate, zone),
      subject: { type: "settlement", id: s.id, label: s.driverName },
      related: [{ type: DRIVER_KIND, id: s.driverId, label: s.driverName }],
      facts: {
        periodStart: s.periodStart,
        periodEnd: s.periodEnd,
        dueOn: s.payDate,
        daysLeft: daysBetween(today, s.payDate),
        // A draft's is worked out each time it is read.
        ...(draft || s.netPay === null ? {} : { cost: Number(s.netPay) }),
      },
      reads: ["driver_pay"],
      fixes: [draft ? "settlements.approve" : "settlements.pay"],
    };
  });
}

type Waiting = Awaited<ReturnType<typeof review>>;
// Working bonuses out reads months of trips, and the list is asked for all day.
// Kept per process and tenant until somebody decides one or changes a program,
// or for ten minutes.
const BONUSES_KEPT_MS = 10 * 60_000;
const bonuses = new Map<string, { seen: string; at: number; answer: Promise<Waiting> }>();

async function bonusesWaiting(db: Db, now: Date, today: string): Promise<Waiting> {
  const [programs] = await db
    .select({ n: sql<number>`count(*)::int`, last: sql<string | null>`max(${bonusProgram.updatedAt})::text` })
    .from(bonusProgram);
  if (!programs?.n) return [];
  const [awards] = await db
    .select({
      n: sql<number>`count(*)::int`,
      last: sql<string | null>`greatest(max(${bonusAward.decidedAt}), max(${bonusAward.undoneAt}))::text`,
    })
    .from(bonusAward);
  const key = `${currentTenantId()}`;
  const seen = JSON.stringify([programs, awards, today]);
  const had = bonuses.get(key);
  if (had?.seen === seen && now.getTime() - had.at < BONUSES_KEPT_MS) return had.answer;
  for (const [k, { at }] of bonuses) if (now.getTime() - at >= BONUSES_KEPT_MS) bonuses.delete(k);
  const answer = review(db, now);
  bonuses.set(key, { seen, at: now.getTime(), answer });
  // A failure is not kept.
  answer.catch(() => {
    if (bonuses.get(key)?.answer === answer) bonuses.delete(key);
  });
  return answer;
}

export async function bonusItems({ db, now, today, zone }: Ctx): Promise<Candidate[]> {
  return (await bonusesWaiting(db, now, today)).map((r) => ({
    kind: "bonus_to_review",
    key: `bonus_to_review:${r.program.id}:${r.driver.id}:${r.key}`,
    urgency: "today",
    dueAt: dayOver(r.to, zone),
    subject: { type: "bonus_program", id: r.program.id, label: r.program.name },
    related: [{ type: DRIVER_KIND, id: r.driver.id, label: r.driver.name }],
    facts: {
      periodStart: r.from,
      periodEnd: r.to,
      ...(typeof r.result?.amount === "number" ? { cost: r.result.amount } : {}),
    },
    reads: ["driver_pay"],
    fixes: ["bonusAwards.decide"],
  }));
}

// ---- the books ----

// So many days ahead a bill is listed.
const BILL_DAYS = 7;

export async function billItems({ db, today, zone }: Ctx): Promise<Candidate[]> {
  const paid = sql<string>`coalesce((select sum(a.amount) from ${billPaymentApplication} a
    join ${billPayment} p on p.id = a.payment_id where a.bill_id = ${bill}.id and p.voided_at is null), 0)`;
  const rows = await db
    .select({
      id: bill.id,
      number: bill.billNumber,
      dueOn: bill.dueOn,
      left: sql<string>`${bill.total} - ${paid}`,
      vendorName: vendor.name,
    })
    .from(bill)
    .innerJoin(vendor, eq(vendor.id, bill.vendorId))
    .where(
      and(isNull(bill.voidedAt), lte(bill.dueOn, addDays(today, BILL_DAYS)), sql`${paid} < ${bill.total}`),
    )
    .orderBy(bill.dueOn, bill.id)
    .limit(MOST);
  return rows.map((b) => ({
    kind: "bill_due",
    key: `bill_due:${b.id}`,
    urgency: byDay(b.dueOn, today),
    dueAt: dayOver(b.dueOn, zone),
    subject: { type: "bill", id: b.id, label: b.number },
    related: [],
    facts: {
      vendor: b.vendorName,
      dueOn: b.dueOn,
      daysLeft: daysBetween(today, b.dueOn),
      cost: Number(b.left),
    },
    reads: ["books"],
    fixes: ["accounting.createBillPayment"],
  }));
}

// One item an account, however many lines a statement brought.
export async function bankItems({ db, today, zone }: Ctx): Promise<Candidate[]> {
  const rows = await db
    .select({
      id: bankAccount.id,
      name: ledgerAccount.name,
      lines: sql<number>`count(*)::int`,
      first: sql<string>`min(${bankLine.postedOn})::text`,
    })
    .from(bankLine)
    .innerJoin(bankAccount, eq(bankAccount.id, bankLine.bankAccountId))
    .innerJoin(ledgerAccount, eq(ledgerAccount.id, bankAccount.accountId))
    .where(
      and(
        isNull(bankAccount.archivedAt),
        isNull(bankLine.ignoredAt),
        lte(bankLine.postedOn, today),
        sql`not exists (select 1 from ${bankMatch} m where m.bank_line_id = ${bankLine}.id)`,
      ),
    )
    .groupBy(bankAccount.id, ledgerAccount.name);
  return rows.map((r) => ({
    kind: "bank_lines_to_match",
    key: `bank_lines_to_match:${r.id}`,
    urgency: "today",
    dueAt: dayOver(r.first, zone),
    subject: { type: "bank_account", id: r.id, label: r.name },
    related: [],
    facts: { lines: r.lines },
    reads: ["books"],
    fixes: ["accounting.matchBankLines"],
  }));
}

// ---- what drivers entered ----

export async function trailerItems({ db }: Ctx): Promise<Candidate[]> {
  const rows = await db
    .select({ id: trailer.id, number: trailer.unitNumber, addedAt: trailer.createdAt })
    .from(trailer)
    .where(and(eq(trailer.needsReview, true), isNull(trailer.archivedAt)))
    .orderBy(trailer.createdAt, trailer.id)
    .limit(MOST);
  return rows.map((t) => ({
    kind: "trailer_to_check",
    key: `trailer_to_check:${t.id}`,
    urgency: "soon",
    dueAt: t.addedAt,
    subject: { type: "trailer", id: t.id, label: t.number },
    related: [],
    facts: {},
    reads: ["asset"],
    fixes: ["trailers.update"],
  }));
}

// What needs a look is worked out, not stored: fewer than of the rest.
const MOST_TIPS = 200;

export async function tipItems({ db }: Ctx): Promise<Candidate[]> {
  const tips = (await listTips(db, { needsReview: true, limit: MOST_TIPS })).slice(0, MOST_TIPS);
  if (!tips.length) return [];
  const names = new Map(
    (
      await db
        .select({ id: facility.id, name: facility.name })
        .from(facility)
        .where(sql`${facility.id} = any(${sql.param([...new Set(tips.map((t) => t.facilityId))])}::uuid[])`)
    ).map((f) => [f.id, f.name]),
  );
  return tips.map((t) => ({
    kind: "tip_to_review",
    key: `tip_to_review:${t.id}`,
    urgency: "soon",
    dueAt: t.createdAt,
    subject: { type: "facility_tip", id: t.id, label: names.get(t.facilityId) ?? "" },
    related: [],
    facts: { topic: t.topic },
    reads: ["facility"],
    fixes: ["facilityTips.update"],
  }));
}
