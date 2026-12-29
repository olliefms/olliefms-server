import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  accountingBook,
  accountingClose,
  carrierStatement,
  carrierStatementLoad,
  invoice,
  invoiceLine,
  load,
  loadRateItem,
  loadStop,
  type RateItemType,
  settlement,
  settlementLine,
  trip,
  tripStop,
} from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { dayEnd, dayStart } from "../fleet/days.js";
import { accountingState } from "../http/problems.js";
import { localDay } from "../ifta/distance.js";
import { cents } from "../loads/store.js";
import { payOf } from "../policy/trips.js";
import { dayIn } from "../settlements/compute.js";
import { deliveredAtOf } from "../trips/coverage.js";
import { findTrips } from "../trips/store.js";
import { notReconciled } from "./bank.js";
import type { RuleKey } from "./chart.js";
import { type Movement, type MovementLine, negated } from "./movements.js";
import {
  type BookRow,
  dayAfter,
  drainWithin,
  findBook,
  pendingCounts,
  postMovements,
  redateLate,
} from "./post.js";
import { type Check, checks } from "./reports.js";
import { ACCOUNTING_OPEN_LOCK, bookEvent, lockedBook } from "./store.js";

// Closing a month (AC8, AC9): what was earned and not billed, and what drivers
// earned and no statement counts yet, is accrued on its last day and taken
// back out the day after; from then on nothing is dated in it.

export type CloseRow = typeof accountingClose.$inferSelect;
type Read = Pick<Tx, "select" | "execute">;

const lastOfMonth = (day: string) => dayAfter(day).endsWith("-01");
// The last day of the month a day is in.
export function monthEnd(day: string): string {
  const d = new Date(`${day.slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return dayAfter(d.toISOString().slice(0, 10), -1);
}
// The next month to close.
export const nextClose = (book: BookRow) =>
  monthEnd(book.closedThrough ? dayAfter(book.closedThrough) : book.startsOn);

// ---- what a close accrues ----

export type UnbilledLine = {
  loadId: string;
  loadNumber: string;
  customerId: string;
  deliveredOn: string;
  type: RateItemType;
  cents: number;
};

// Revenue of loads delivered (or cancelled as a TONU) in the books' days up to
// `through`, on no invoice dated by then.
export async function unbilledRevenue(db: Read, book: BookRow, through: string): Promise<UnbilledLine[]> {
  const zone = await fleetZone(db);
  const from = sql`${dayAfter(book.startsOn, -2)}::timestamptz`;
  const to = sql`${dayAfter(through, 2)}::timestamptz`;
  const rows = await db
    .select({
      loadId: load.id,
      loadNumber: load.loadNumber,
      customerId: load.customerId,
      kind: load.kind,
      cancelledAt: load.cancelledAt,
      cancelReason: load.cancelReason,
      type: loadRateItem.type,
      amount: loadRateItem.amount,
    })
    .from(loadRateItem)
    .innerJoin(load, eq(load.id, loadRateItem.loadId))
    .where(
      and(
        sql`(${load.cancelledAt} is null or ${load.cancelReason} = 'tonu')`,
        // Only loads left for delivery in those days are worth a closer look:
        // the exact day is worked out below.
        sql`(${load.cancelledAt} between ${from} and ${to} or exists (
          select 1 from ${loadStop} ls join ${tripStop} ts on ts.load_stop_id = ls.id
          where ls.load_id = ${load}.id and ls.type = 'delivery' and ts.actual_departure between ${from} and ${to}))`,
        sql`not exists (
          select 1 from ${invoiceLine} il join ${invoice} i on i.id = il.invoice_id
          where il.rate_item_id = ${loadRateItem}.id and i.invoiced_on <= ${through}::date
            and (i.voided_at is null or i.voided_at >= ${dayEnd(through, zone)}))`,
      ),
    )
    .orderBy(load.loadNumber, load.id, loadRateItem.position);
  const live = rows.filter((r) => r.cancelledAt === null && r.kind === "freight");
  const ids = [...new Set(live.map((r) => r.loadId))];
  const delivered = new Map<string, Date | null>();
  for (let i = 0; i < ids.length; i += 5000) {
    for (const [id, at] of await deliveredAtOf(db, ids.slice(i, i + 5000))) delivered.set(id, at);
  }
  const out: UnbilledLine[] = [];
  for (const r of rows) {
    const at = r.cancelledAt ? (r.type === "tonu" ? r.cancelledAt : null) : (delivered.get(r.loadId) ?? null);
    if (!at) continue;
    const on = dayIn(at, zone);
    if (on < book.startsOn || on > through) continue;
    out.push({
      loadId: r.loadId,
      loadNumber: r.loadNumber,
      customerId: r.customerId,
      deliveredOn: on,
      type: r.type,
      cents: cents(r.amount),
    });
  }
  await lessStatements(db, out, through, zone);
  return out.filter((l) => l.cents !== 0);
}

// What a carrier's statement already took as income for a load with no
// invoice is not earned a second time.
async function lessStatements(db: Read, lines: UnbilledLine[], through: string, zone: string) {
  if (!lines.length) return;
  const rows = await db
    .select({ loadId: carrierStatementLoad.loadId, extra: sql<string>`sum(${carrierStatementLoad.extra})` })
    .from(carrierStatementLoad)
    .innerJoin(carrierStatement, eq(carrierStatement.id, carrierStatementLoad.statementId))
    .where(
      and(
        sql`${carrierStatementLoad.loadId} = any(${sql.param([...new Set(lines.map((l) => l.loadId))])}::uuid[])`,
        sql`${carrierStatementLoad.extra} > 0 and ${carrierStatement.recordedAt} is not null`,
        sql`${carrierStatement.periodEnd} <= ${through}::date`,
        sql`(${carrierStatement.voidedAt} is null or ${carrierStatement.voidedAt} >= ${dayEnd(through, zone)})`,
      ),
    )
    .groupBy(carrierStatementLoad.loadId);
  const taken = new Map(rows.map((r) => [r.loadId, cents(r.extra)]));
  for (const l of lines) {
    const n = Math.max(0, Math.min(l.cents, taken.get(l.loadId) ?? 0));
    l.cents -= n;
    taken.set(l.loadId, (taken.get(l.loadId) ?? 0) - n);
  }
}

export type UnsettledTrip = {
  tripId: string;
  tripNumber: string;
  driverId: string;
  classification: string;
  truckId: string | null;
  endedOn: string;
  // Null while the trip's pay can't be worked out: it is not accrued.
  cents: number | null;
};

// Pay of trips that ended (delivered counts, completed or not) in the books'
// days up to `through`, on no approved statement whose period ended by then.
export async function unsettledPay(db: Read, book: BookRow, through: string): Promise<UnsettledTrip[]> {
  const zone = await fleetZone(db);
  const ended = sql`coalesce(${trip.cancelledAt}, ${trip.deliveredAt}, ${trip.completedAt})`;
  const rows = await db
    .select({ id: trip.id, at: sql<number>`extract(epoch from ${ended})::float8` })
    .from(trip)
    .where(
      and(
        sql`(${trip.completedAt} is not null or ${trip.deliveredAt} is not null or (${trip.cancelledAt} is not null and ${trip.dispatchedAt} is not null))`,
        sql`${ended} >= ${dayStart(book.startsOn, zone)} and ${ended} < ${dayEnd(through, zone)}`,
        sql`exists (select 1 from (values (${trip}.driver_id), (${trip}.co_driver_id)) as d(id)
          where d.id is not null and not exists (
            select 1 from ${settlementLine} l join ${settlement} s on s.id = l.settlement_id
            where l.trip_id = ${trip}.id and l.driver_id = d.id and s.approved_at is not null
              and s.period_end <= ${through}::date))`,
      ),
    );
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const settled = await db.execute(sql`
    select l.trip_id, l.driver_id from ${settlementLine} l join ${settlement} s on s.id = l.settlement_id
    where l.trip_id = any(${sql.param(ids)}::uuid[]) and s.approved_at is not null and s.period_end <= ${through}::date`);
  const done = new Set(
    (settled.rows as Array<Record<string, string>>).map((r) => `${r.trip_id}:${r.driver_id}`),
  );
  const classes = new Map(
    (
      (await db.execute(sql`select id, classification from driver`)).rows as Array<Record<string, string>>
    ).map((r) => [r.id as string, r.classification as string]),
  );
  const endedOn = new Map(rows.map((r) => [r.id, localDay(new Date(r.at * 1000), zone)]));
  const out: UnsettledTrip[] = [];
  for (let i = 0; i < ids.length; i += 500) {
    for (const record of await findTrips(db, ids.slice(i, i + 500))) {
      for (const crew of record.drivers) {
        if (done.has(`${record.id}:${crew.id}`)) continue;
        const { total } = payOf(record, crew);
        if (total === 0) continue;
        out.push({
          tripId: record.id,
          tripNumber: record.tripNumber,
          driverId: crew.id,
          classification: classes.get(crew.id) ?? "company",
          truckId: record.truckId,
          endedOn: endedOn.get(record.id) ?? through,
          cents: total === null ? null : cents(total),
        });
      }
    }
  }
  return out.sort((a, b) => a.endedOn.localeCompare(b.endedOn) || a.tripNumber.localeCompare(b.tripNumber));
}

// What the books' settings accrue; a fleet that bills or settles elsewhere
// turns that part off, and nothing is worked out for it.
const earned = async (db: Read, book: BookRow, through: string) => ({
  unbilled: book.accrueRevenue ? await unbilledRevenue(db, book, through) : [],
  unpaid: book.accrueDriverPay ? await unsettledPay(db, book, through) : [],
});

const LINES_AN_ENTRY = 1000;

function accruals(
  book: BookRow,
  through: string,
  unbilled: UnbilledLine[],
  unpaid: UnsettledTrip[],
): Movement[] {
  const revenue: MovementLine[] = book.accrueRevenue
    ? unbilled.flatMap((u): MovementLine[] => [
        { rule: "unbilled", cents: u.cents, basis: "accrual", customerId: u.customerId, loadId: u.loadId },
        {
          rule: `revenue.${u.type}`,
          cents: -u.cents,
          basis: "accrual",
          customerId: u.customerId,
          loadId: u.loadId,
        },
      ])
    : [];
  const pay: MovementLine[] = book.accrueDriverPay
    ? unpaid.flatMap((u): MovementLine[] => {
        if (u.cents === null) return [];
        const dims = { driverId: u.driverId, tripId: u.tripId, truckId: u.truckId };
        return [
          {
            rule: `driver_pay.${u.classification}` as RuleKey,
            cents: u.cents,
            basis: "accrual",
            ...dims,
          },
          { rule: "accrued_pay", cents: -u.cents, basis: "accrual", ...dims },
        ];
      })
    : [];
  const out: Movement[] = [];
  for (const [key, name, lines] of [
    ["revenue", "Delivered and not billed", revenue],
    ["pay", "Driver pay not on a statement", pay],
  ] as const) {
    // Two lines a load or trip; an entry holds at most so many.
    for (let i = 0; i < lines.length; i += LINES_AN_ENTRY) {
      const part = lines.slice(i, i + LINES_AN_ENTRY);
      const n = i / LINES_AN_ENTRY + 1;
      const memo = `${name} at ${through}`;
      out.push(
        { key: `accrue:${key}:${n}`, on: through, memo, lines: part },
        {
          key: `release:${key}:${n}`,
          on: dayAfter(through),
          memo: `${memo}, taken back out`,
          lines: negated(part),
        },
      );
    }
  }
  return out;
}

// ---- the checklist ----

export type Checklist = {
  through: string;
  // What stops the close.
  blockers: string[];
  posting: { waiting: number; failed: number };
  // Worth a look first; none of them stops it.
  expensesToReview: number;
  draftStatements: number;
  unbilled: { loads: number; amount: number };
  unsettled: { trips: number; amount: number; unknown: Array<{ tripId: string; tripNumber: string }> };
  // Bank and card accounts not proved to a statement up to that day.
  notReconciled: Awaited<ReturnType<typeof notReconciled>>;
  checks: Check[];
};

const sum = (xs: Array<{ cents: number | null }>) => xs.reduce((a, x) => a + (x.cents ?? 0), 0) / 100;

export function refusal(book: BookRow, through: string, today: string): string | null {
  if (!lastOfMonth(through)) return "Close through the last day of a month";
  if (through < book.startsOn) return `The books start on ${book.startsOn}`;
  if (book.closedThrough && through <= book.closedThrough) {
    return `The books are closed through ${book.closedThrough} already`;
  }
  if (through >= today) return "The month is not over yet";
  return null;
}

export async function checklist(db: Read, book: BookRow, through: string, today: string): Promise<Checklist> {
  const posting = await pendingCounts(db);
  const { unbilled, unpaid } = await earned(db, book, through);
  const unknown = new Map(unpaid.filter((u) => u.cents === null).map((u) => [u.tripId, u.tripNumber]));
  const count = async (q: ReturnType<typeof sql>) =>
    Number(((await db.execute(q)).rows[0] as { n: string | number } | undefined)?.n ?? 0);
  const no = refusal(book, through, today);
  return {
    through,
    blockers: [
      ...(no ? [no] : []),
      ...(posting.failed
        ? [`${posting.failed} changed records could not be posted; see GET /v1/accounting/books`]
        : []),
    ],
    posting,
    expensesToReview: await count(
      sql`select count(*) as n from expense where status = 'submitted' and incurred_on <= ${through}::date`,
    ),
    draftStatements: await count(
      sql`select count(*) as n from ${settlement} s where s.approved_at is null and s.period_end <= ${through}::date`,
    ),
    unbilled: { loads: new Set(unbilled.map((u) => u.loadId)).size, amount: sum(unbilled) },
    unsettled: {
      trips: new Set(unpaid.map((u) => u.tripId)).size,
      amount: sum(unpaid),
      unknown: [...unknown].map(([tripId, tripNumber]) => ({ tripId, tripNumber })),
    },
    notReconciled: await notReconciled(db, through),
    checks: await checks(db, through),
  };
}

// ---- closing and reopening ----

export async function closeThrough(
  tx: Tx,
  actor: SignedIn,
  input: { through?: string | undefined; note?: string | null | undefined },
  today: string,
): Promise<CloseRow> {
  const book = await lockedBook(tx);
  const through = input.through ?? nextClose(book);
  const no = refusal(book, through, today);
  if (no) throw accountingState(no);
  await drainWithin(tx, book);
  const { failed } = await pendingCounts(tx);
  if (failed) {
    throw accountingState(`${failed} changed records could not be posted; put them right before closing`);
  }
  const [row] = await tx
    .insert(accountingClose)
    .values({ through, note: input.note ?? null, closedBy: actor.principalId })
    .returning();
  if (!row) throw new Error("accounting_close insert returned no row");
  // A record changed while this reads would count as billed here and not be
  // posted. Its mark comes with it: when one has come, the money records wait
  // while this reads again (their trigger takes the same lock shared).
  let movements: Movement[] = [];
  for (let settled = false; ; settled = true) {
    const { unbilled, unpaid } = await earned(tx, book, through);
    movements = accruals(book, through, unbilled, unpaid);
    if ((await drainWithin(tx, book)) === 0 || settled) break;
    await lockForTenant(tx, ACCOUNTING_OPEN_LOCK);
    await drainWithin(tx, book);
  }
  await postMovements(tx, book, { kind: "accounting_close", id: row.id }, movements);
  await tx.update(accountingBook).set({ closedThrough: through }).where(eq(accountingBook.id, book.id));
  await bookEvent(tx, actor, "closed", book.id, { through, closeId: row.id });
  return row;
}

// Takes back the latest close: its accruals come out, and the days since the
// close before it are open again.
export async function reopen(tx: Tx, actor: SignedIn, reason: string): Promise<CloseRow> {
  const book = await lockedBook(tx);
  const [last, before] = await tx
    .select()
    .from(accountingClose)
    .where(isNull(accountingClose.reopenedAt))
    .orderBy(desc(accountingClose.through))
    .limit(2);
  if (!last) throw accountingState("No month is closed");
  const [row] = await tx
    .update(accountingClose)
    .set({ reopenedAt: new Date(), reopenedBy: actor.principalId, reopenReason: reason })
    .where(eq(accountingClose.id, last.id))
    .returning();
  await tx
    .update(accountingBook)
    .set({ closedThrough: before?.through ?? null })
    .where(eq(accountingBook.id, book.id));
  const open = (await findBook(tx)) as BookRow;
  await postMovements(tx, open, { kind: "accounting_close", id: last.id }, []);
  await redateLate(tx, open);
  await bookEvent(tx, actor, "reopened", book.id, { through: last.through, closeId: last.id, reason });
  return row as CloseRow;
}

export const listCloses = (db: Pick<Tx, "select">) =>
  db.select().from(accountingClose).orderBy(desc(accountingClose.closedAt)).limit(200);
