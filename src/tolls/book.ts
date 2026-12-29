import { and, asc, eq, inArray, isNull, or, type SQL, sql } from "drizzle-orm";
import type { Tx } from "../db/client.js";
import { expense, tollAccount, tollCharge } from "../db/schema/index.js";
import { createExpense, type ExpenseWriter } from "../expenses/store.js";
import { fleetToday } from "../fleet/common.js";
import { cents } from "../loads/store.js";
import { type ChargeRow, unbooked } from "./match.js";
import {
  type ChargeQuery,
  chargeFilters,
  dollars,
  emit,
  lockTolls,
  TOLL_ACCOUNT_KIND,
  toCheck,
  tollState,
  unavailable,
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

type Group = { key: string; rows: ChargeRow[] };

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

const nobodys = and(isNull(tollCharge.truckId), isNull(tollCharge.trailerId)) as SQL;
// The account's own fee names no vehicle, and needs none.
const accountFee = sql`(${tollCharge.kind} = 'fee' and ${tollCharge.tagKey} is null and ${tollCharge.plate} is null
  and ${tollCharge.unitNumber} is null)`;
const unmatched = sql`(${nobodys} and not ${accountFee})`;
const disputed = sql`(${tollCharge.review} is not distinct from 'disputed')`;

const plusDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export async function bookTolls(
  tx: Tx,
  w: ExpenseWriter,
  q: Pick<ChargeQuery, "accountId" | "importId" | "truckId" | "tripId" | "from" | "to">,
  options: { dryRun: boolean; evenIfEntered: boolean },
  now = new Date(),
): Promise<Booked> {
  await lockTolls(tx);
  const open = and(unbooked, chargeFilters(q));
  const [left] = await tx
    .select({
      disputed: sql<number>`(count(*) filter (where ${disputed}))::int`,
      unmatched: sql<number>`(count(*) filter (where not ${disputed} and ${unmatched}))::int`,
      toCheck: sql<number>`(count(*) filter (where not ${disputed} and not ${unmatched} and ${toCheck}))::int`,
    })
    .from(tollCharge)
    .where(open);
  const rows = await tx
    .select()
    .from(tollCharge)
    .where(and(open, sql`not ${disputed}`, sql`not ${unmatched}`, sql`not ${toCheck}`))
    .orderBy(asc(tollCharge.occurredOn), asc(tollCharge.id));
  const groups = new Map<string, Group>();
  for (const r of rows) {
    const key = keyOf(r);
    const g = groups.get(key);
    if (g) g.rows.push(r);
    else groups.set(key, { key, rows: [r] });
  }
  const names = new Map(
    (await tx.select({ id: tollAccount.id, name: tollAccount.name }).from(tollAccount)).map((a) => [
      a.id,
      a.name,
    ]),
  );
  const today = await fleetToday(tx, now);
  const out: TollGroupBooked[] = [];
  let credits = 0;
  for (const g of groups.values()) {
    const first = g.rows[0] as ChargeRow;
    const last = g.rows.at(-1) as ChargeRow;
    const amount = g.rows.reduce((n, r) => n + cents(r.amount), 0);
    // Money back with nothing to take it from waits for the next tolls.
    if (amount <= 0) {
      credits += g.rows.length;
      continue;
    }
    out.push({
      expenseId: null,
      accountId: first.accountId,
      truckId: first.truckId,
      trailerId: first.trailerId,
      driverId: first.driverId,
      tripId: first.tripId,
      from: first.occurredOn,
      to: last.occurredOn,
      charges: g.rows.length,
      amount,
      perhapsEntered: await perhapsEntered(tx, first, last),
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
    const booked = [...groups.values()].filter((g) => g.rows.reduce((n, r) => n + cents(r.amount), 0) > 0);
    for (const [i, g] of booked.entries()) {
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
      await put(tx, g.rows, made.id, false);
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
async function perhapsEntered(tx: Tx, first: ChargeRow, last: ChargeRow): Promise<string[]> {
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
            sql`${expense.incurredOn} between ${first.occurredOn} and ${plusDays(last.occurredOn, 35)}`,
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
  const rows = await tx.select().from(tollCharge).where(eq(tollCharge.expenseId, expenseId));
  if (!rows.length) return undefined;
  if (rows.some((r) => !r.attached)) {
    throw tollState("This expense was made from its tolls: delete it, or void it once reviewed");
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
