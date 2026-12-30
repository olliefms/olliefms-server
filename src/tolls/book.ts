import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { expense, tollAccount, tollCharge } from "../db/schema/index.js";
import { createExpense, type ExpenseWriter, liveDocumentCount, payEffectOf } from "../expenses/store.js";
import { fleetToday } from "../fleet/common.js";
import { cents } from "../loads/store.js";
import { assertNotSettled } from "../settlements/lock.js";
import { plateKeyOf } from "./csv.js";
import { type ChargeRow, unbooked } from "./match.js";
import {
  type ChargeQuery,
  chargeFilters,
  disputed,
  dollars,
  emit,
  lockTolls,
  TOLL_ACCOUNT_KIND,
  toCheck,
  tollState,
  unavailable,
  unmatched,
  waitsToCheck,
  waitsUnmatched,
} from "./store.js";

// Tolls into expenses (decisions TL8 to TL10). The expense is the money: it is
// reviewed, charged to an owner-operator, posted and totalled like any other.
// Its charges say, plaza by plaza, what it is made of.

export type TollGroupBooked = {
  // Null in a trial run.
  expenseId: string | null;
  accountId: string;
  truckId: string | null;
  trailerId: string | null;
  driverId: string | null;
  tripId: string | null;
  from: string;
  to: string;
  charges: number;
  // In a trial run, to put them under an expense there already; money back from
  // another trip may be among them.
  chargeIds: string[] | null;
  // In cents.
  amount: number;
  // Toll expenses already there for the same trip or days, with no plazas under
  // them: perhaps the same tolls, entered as one sum.
  perhapsEntered: string[];
};
export type Booked = {
  groups: TollGroupBooked[];
  // What was left, and why.
  left: { unmatched: number; toCheck: number; disputed: number; credits: number };
};

// One expense for a trip's tolls, or for a vehicle, driver and month without a
// trip, of one account.
const keyOf = (c: ChargeRow) =>
  JSON.stringify([
    c.accountId,
    c.truckId,
    c.trailerId,
    c.driverId,
    c.tripId,
    c.tripId ? null : c.occurredOn.slice(0, 7),
  ]);

const whoseOf = (c: ChargeRow) => JSON.stringify([c.accountId, c.truckId, c.trailerId, c.driverId]);

const plusDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export async function bookTolls(
  tx: Tx,
  w: ExpenseWriter,
  q: Pick<ChargeQuery, "accountId" | "importId" | "truckId" | "tripId" | "from" | "to">,
  options: { dryRun: boolean; evenIfEntered: boolean; expected?: number | undefined },
  now = new Date(),
): Promise<Booked> {
  await lockTolls(tx);
  const open = and(unbooked, chargeFilters(q));
  const [left] = await tx
    .select({
      disputed: sql<number>`(count(*) filter (where ${disputed}))::int`,
      unmatched: sql<number>`(count(*) filter (where ${waitsUnmatched}))::int`,
      toCheck: sql<number>`(count(*) filter (where ${waitsToCheck}))::int`,
    })
    .from(tollCharge)
    .where(open);
  const rows = await tx
    .select()
    .from(tollCharge)
    .where(and(open, sql`not ${disputed}`, sql`not ${unmatched}`, sql`not ${toCheck}`))
    .orderBy(asc(tollCharge.occurredOn), asc(tollCharge.id));
  const waiting = await refundsOfHeld(tx, rows);
  const byKey = new Map<string, ChargeRow[]>();
  for (const r of rows.filter((x) => !waiting.has(x.id)))
    byKey.set(keyOf(r), [...(byKey.get(keyOf(r)) ?? []), r]);
  const sumOf = (xs: ChargeRow[]) => xs.reduce((n, r) => n + cents(r.amount), 0);
  const groups = [...byKey.values()].filter((g) => sumOf(g) > 0);
  // Money back for a trip that has no more tolls comes off the dearest other
  // expense of the same vehicle and driver; with none, it waits for one.
  let credits = waiting.size;
  for (const back of [...byKey.values()].filter((g) => sumOf(g) <= 0)) {
    const into = groups
      .filter((g) => whoseOf(g[0] as ChargeRow) === whoseOf(back[0] as ChargeRow))
      .sort((a, b) => sumOf(b) - sumOf(a))[0];
    if (into && sumOf(into) + sumOf(back) > 0) into.push(...back);
    else credits += back.length;
  }
  const names = new Map(
    (await tx.select({ id: tollAccount.id, name: tollAccount.name }).from(tollAccount)).map((a) => [
      a.id,
      a.name,
    ]),
  );
  const today = await fleetToday(tx, now);
  const out: TollGroupBooked[] = [];
  for (const g of groups) {
    const first = g[0] as ChargeRow;
    const days = g.map((r) => r.occurredOn).sort();
    const [from, to] = [days[0] as string, days.at(-1) as string];
    out.push({
      expenseId: null,
      accountId: first.accountId,
      truckId: first.truckId,
      trailerId: first.trailerId,
      driverId: first.driverId,
      tripId: first.tripId,
      from,
      to,
      charges: g.length,
      chargeIds: options.dryRun ? g.map((r) => r.id) : null,
      amount: sumOf(g),
      perhapsEntered: await perhapsEntered(tx, first, from, to),
    });
  }
  const sum = out.reduce((n, g) => n + g.amount, 0);
  if (options.expected !== undefined && options.expected !== sum) {
    throw tollState("The tolls to book come to another amount now; look at them again", {
      amount: sum / 100,
    });
  }
  const doubles = out.filter((g) => g.perhapsEntered.length);
  if (!options.dryRun && doubles.length && !options.evenIfEntered) {
    throw tollState(
      "Some of these tolls may be entered already, as one sum: put them under that expense, or say evenIfEntered",
      { expenseIds: [...new Set(doubles.flatMap((g) => g.perhapsEntered))] },
    );
  }
  if (!options.dryRun) {
    for (const [i, g] of groups.entries()) {
      const said = out[i] as TollGroupBooked;
      const made = await createExpense(
        tx,
        w,
        {
          category: "toll",
          amount: said.amount / 100,
          paidBy: "company",
          // A clock ahead of the company's may already be on tomorrow.
          incurredOn: said.to > today ? today : said.to,
          vendor: names.get(said.accountId) ?? null,
          notes: `${said.charges} ${said.charges === 1 ? "charge" : "charges"}, ${said.from} to ${said.to}`,
          driverId: said.driverId,
          truckId: said.truckId,
          trailerId: said.trailerId,
          tripId: said.tripId,
        },
        now,
      );
      said.expenseId = made.id;
      await put(tx, g, made.id, false);
    }
  }
  return {
    groups: out,
    left: {
      unmatched: left?.unmatched ?? 0,
      toCheck: left?.toCheck ?? 0,
      disputed: left?.disputed ?? 0,
      credits,
    },
  };
}

// Money back for a toll that is itself held back, disputed or still to check:
// it waits with that toll, or it would come off good ones.
async function refundsOfHeld(tx: Tx, rows: ChargeRow[]): Promise<Set<string>> {
  const refunds = rows.filter((r) => cents(r.amount) < 0);
  const waiting = new Set<string>();
  if (!refunds.length) return waiting;
  const held = await tx
    .select()
    .from(tollCharge)
    .where(and(unbooked, or(disputed, toCheck), sql`${tollCharge.amount} > 0`))
    .orderBy(asc(tollCharge.id));
  const text = (s: string | null) => s?.trim().toLowerCase() ?? null;
  for (const r of refunds) {
    const i = held.findIndex(
      (h) =>
        h.accountId === r.accountId &&
        cents(h.amount) === -cents(r.amount) &&
        (r.exitPlaza === null || text(h.exitPlaza) === text(r.exitPlaza)) &&
        ((h.tagKey !== null && h.tagKey === r.tagKey) ||
          (h.plate !== null && r.plate !== null && plateKeyOf(h.plate) === plateKeyOf(r.plate)) ||
          (h.truckId !== null && h.truckId === r.truckId)),
    );
    if (i < 0) continue;
    held.splice(i, 1);
    waiting.add(r.id);
  }
  return waiting;
}

async function put(tx: Tx, rows: ChargeRow[], expenseId: string, attached: boolean) {
  await tx
    .update(tollCharge)
    .set({ expenseId, attached })
    .where(
      inArray(
        tollCharge.id,
        rows.map((r) => r.id),
      ),
    );
}

// Company-paid toll expenses with no charges under them, of the same trip, or
// of the same truck (or none named) from the first toll to a month after the
// last, when a statement for it would have come.
async function perhapsEntered(tx: Tx, first: ChargeRow, from: string, to: string): Promise<string[]> {
  const rows = await tx
    .select({ id: expense.id })
    .from(expense)
    .where(
      and(
        eq(expense.category, "toll"),
        eq(expense.paidBy, "company"),
        isNull(expense.voidedAt),
        sql`not exists (select 1 from toll_charge c where c.expense_id = ${expense}.id)`,
        or(
          first.tripId ? eq(expense.tripId, first.tripId) : undefined,
          and(
            isNull(expense.tripId),
            first.truckId
              ? or(isNull(expense.truckId), eq(expense.truckId, first.truckId))
              : isNull(expense.truckId),
            first.trailerId
              ? or(isNull(expense.trailerId), eq(expense.trailerId, first.trailerId))
              : isNull(expense.trailerId),
            sql`${expense.incurredOn} between ${from} and ${plusDays(to, 35)}`,
          ),
        ),
      ),
    )
    .orderBy(asc(expense.id))
    .limit(20);
  return rows.map((r) => r.id);
}

// Puts charges under a toll expense that was there already: a monthly sum, or
// a deduction on a carrier's statement. They must come to its amount, so nothing
// about the expense, its review or anyone's pay changes.
export async function attachTolls(
  tx: Tx,
  w: Pick<ExpenseWriter, "actor">,
  expenseId: string,
  pick: { chargeIds?: string[] | undefined; importId?: string | undefined },
): Promise<{ charges: number; amount: number } | undefined> {
  await lockTolls(tx);
  const [e] = await tx.select().from(expense).where(eq(expense.id, expenseId)).for("update");
  if (!e) return undefined;
  if (e.category !== "toll") throw tollState("Only an expense of category toll has tolls under it");
  if (e.voidedAt) throw tollState("This expense is voided");
  if (e.paidBy !== "company")
    throw tollState("A toll account's tolls are the company's to pay, not a driver's");
  const [has] = await tx
    .select({ id: tollCharge.id })
    .from(tollCharge)
    .where(eq(tollCharge.expenseId, expenseId))
    .limit(1);
  if (has) throw tollState("This expense has its tolls already");
  const ids = pick.chargeIds && [...new Set(pick.chargeIds)];
  const rows = await tx
    .select()
    .from(tollCharge)
    .where(and(unbooked, ids ? inArray(tollCharge.id, ids) : eq(tollCharge.importId, pick.importId ?? "")));
  if (ids && rows.length !== ids.length) {
    throw unavailable("chargeIds", "Some are no tolls, or an expense counts them already");
  }
  if (!rows.length) throw tollState("No toll of this file is left to put under an expense");
  const [waits] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(tollCharge)
    .where(
      and(
        inArray(
          tollCharge.id,
          rows.map((r) => r.id),
        ),
        or(disputed, toCheck),
      ),
    );
  if (waits?.n)
    throw tollState(`${waits.n} of these tolls are disputed, or have a flag that nobody has looked at`);
  const amount = rows.reduce((n, r) => n + cents(r.amount), 0);
  if (amount !== cents(e.amount)) {
    throw tollState(`These tolls come to ${dollars(amount)}, the expense to ${e.amount}`, {
      tolls: amount / 100,
      expense: Number(e.amount),
    });
  }
  await put(tx, rows, expenseId, true);
  for (const accountId of new Set(rows.map((r) => r.accountId))) {
    emit(tx, w.actor, TOLL_ACCOUNT_KIND, "attached", accountId, { expenseId, charges: rows.length });
  }
  return { charges: rows.length, amount };
}

// Takes them off again. Not those an expense was made from: that one is
// deleted or voided.
export async function detachTolls(
  tx: Tx,
  w: Pick<ExpenseWriter, "actor">,
  expenseId: string,
): Promise<{ charges: number } | undefined> {
  await lockTolls(tx);
  const [e] = await tx.select().from(expense).where(eq(expense.id, expenseId)).for("update");
  const rows = await tx.select().from(tollCharge).where(eq(tollCharge.expenseId, expenseId));
  if (!rows.length) return undefined;
  if (rows.some((r) => !r.attached)) {
    throw tollState("This expense was made from its tolls: delete it, or void it once reviewed");
  }
  await assertNotSettled(tx, { expenseId }, "Its tolls can't be taken off");
  // They may be all the paper there is behind what it does to a driver's pay.
  if (e && payEffectOf(e) && !e.documentsWaivedReason && !(await liveDocumentCount(tx, expenseId))) {
    throw tollState("These tolls are the paper behind a change to a driver's pay: link a receipt first");
  }
  await tx
    .update(tollCharge)
    .set({ expenseId: null, attached: false })
    .where(eq(tollCharge.expenseId, expenseId));
  for (const accountId of new Set(rows.map((r) => r.accountId))) {
    emit(tx, w.actor, TOLL_ACCOUNT_KIND, "detached", accountId, { expenseId, charges: rows.length });
  }
  return { charges: rows.length };
}
