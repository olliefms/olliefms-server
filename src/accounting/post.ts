import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  accountingBook,
  type LineBasis,
  ledgerDirty,
  ledgerEntry,
  ledgerLine,
  postingRule,
} from "../db/schema/index.js";
import { fleetZone } from "../fleet/common.js";
import { booksNotOpen } from "../http/problems.js";
import { dayIn } from "../settlements/compute.js";
import { isRuleKey, type RuleKey } from "./chart.js";
import {
  atOpening,
  type Dims,
  type Movement,
  type MovementLine,
  movementsOf,
  SOURCE_KINDS,
  type SourceKind,
} from "./movements.js";

// The poster (decisions AC3, AC4): makes the ledger say what the money records
// say. For each changed record it compares what should be posted
// (src/accounting/movements.ts) with what is, reverses what no longer holds
// and posts what is missing. Running it again changes nothing. Every write to
// the ledger holds LEDGER_WRITE_LOCK, so entry numbers follow one another and
// a close never races a posting; it never locks a money record.

export const LEDGER_WRITE_LOCK = 0x6f6c6c6767;
export const lockLedger = (tx: Tx) => lockForTenant(tx, LEDGER_WRITE_LOCK);

export type BookRow = typeof accountingBook.$inferSelect;
export type EntryRow = typeof ledgerEntry.$inferSelect;
export type LineRow = typeof ledgerLine.$inferSelect;

export async function findBook(db: Pick<Tx, "select">): Promise<BookRow | undefined> {
  const [row] = await db.select().from(accountingBook);
  return row;
}

export const dayAfter = (day: string, days = 1) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

// ---- rules ----

export type RuleSet = { accountFor(key: RuleKey, on: string): string };

const INSTEAD: Partial<Record<RuleKey, RuleKey>> = {
  driver_per_diem: "driver_pay.company",
  carrier_clearing: "bank",
  carrier_escrow: "bank",
  carrier_loan: "company_paid",
};

export async function loadRules(db: Pick<Tx, "select">): Promise<RuleSet> {
  const rows = await db
    .select()
    .from(postingRule)
    .orderBy(asc(postingRule.key), asc(postingRule.effectiveFrom));
  const byKey = new Map<string, typeof rows>();
  for (const r of rows) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  return {
    accountFor(key, on) {
      // Books opened by an older server, while one still ran, lack a newer rule.
      const mine = byKey.get(key) ?? byKey.get(INSTEAD[key] ?? key) ?? [];
      const rule = mine.findLast((r) => r.effectiveFrom <= on) ?? mine[0];
      if (!rule) throw new Error(`no account is set for ${key}`);
      return rule.accountId;
    },
  };
}

// Every line of these entries, in order. The ids go as one parameter, so there
// may be any number of them.
export async function linesOf(db: Pick<Tx, "select">, entryIds: string[]): Promise<Map<string, LineRow[]>> {
  const out = new Map<string, LineRow[]>();
  if (!entryIds.length) return out;
  const rows = await db
    .select()
    .from(ledgerLine)
    .where(sql`${ledgerLine.entryId} = any(${sql.param(entryIds)}::uuid[])`)
    .orderBy(asc(ledgerLine.entryId), asc(ledgerLine.position));
  for (const l of rows) {
    const mine = out.get(l.entryId);
    if (mine) mine.push(l);
    else out.set(l.entryId, [l]);
  }
  return out;
}

// ---- writing entries ----

export type NewLine = Dims & {
  cents: number;
  basis: LineBasis;
  accountId: string;
  ruleKey: string | null;
  description?: string | null;
};
export type NewEntry = Pick<EntryRow, "kind" | "entryOn" | "belongsOn" | "memo"> &
  Partial<
    Pick<EntryRow, "sourceKind" | "sourceId" | "movement" | "signature" | "reversesId" | "createdBy">
  > & {
    lines: NewLine[];
  };

// Appends entries, numbered on from the last. The caller holds the ledger lock.
export async function appendEntries(tx: Tx, entries: NewEntry[]): Promise<EntryRow[]> {
  if (!entries.length) return [];
  const [book] = await tx
    .update(accountingBook)
    .set({ lastEntryNumber: sql`${accountingBook.lastEntryNumber} + ${entries.length}` })
    .returning({ last: accountingBook.lastEntryNumber });
  if (!book) throw booksNotOpen();
  let number = book.last - entries.length;
  const values = entries.map(({ lines: _, ...e }) => {
    number += 1;
    return { ...e, number };
  });
  // Postgres takes at most 65,535 parameters a statement.
  const rows: EntryRow[] = [];
  for (let i = 0; i < values.length; i += 1000) {
    rows.push(
      ...(await tx
        .insert(ledgerEntry)
        .values(values.slice(i, i + 1000))
        .returning()),
    );
  }
  const lines = entries.flatMap((e, i) =>
    e.lines
      .filter((l) => l.cents !== 0)
      .map(({ cents, ...l }, position) => ({
        ...l,
        entryId: (rows[i] as EntryRow).id,
        position: position + 1,
        amount: (cents / 100).toFixed(2),
      })),
  );
  for (let i = 0; i < lines.length; i += 2000) await tx.insert(ledgerLine).values(lines.slice(i, i + 2000));
  return rows;
}

const toCents = (amount: string) => Math.round(Number(amount) * 100);

export function reversalOf(
  e: EntryRow,
  lines: LineRow[],
  entryOn: string,
  extra: Partial<Pick<NewEntry, "memo" | "createdBy" | "belongsOn">> = {},
): NewEntry {
  return {
    kind: "reversal",
    entryOn,
    belongsOn: e.belongsOn,
    memo: `Reversal of entry ${e.number}: ${e.memo}`.slice(0, 500),
    sourceKind: e.sourceKind,
    sourceId: e.sourceId,
    movement: e.movement,
    reversesId: e.id,
    lines: lines.map(({ entryId: _e, position: _p, tenantId: _t, amount, ...l }) => ({
      ...l,
      cents: -toCents(amount),
    })),
    ...extra,
  };
}

// Not undone: no reversal of the entry (by alias or table name) still stands.
export const standing = (entry: string) =>
  sql.raw(`not exists (select 1 from ledger_entry r where r.reverses_id = ${entry}.id
    and not exists (select 1 from ledger_entry rr where rr.reverses_id = r.id))`);

// ---- comparing ----

// A driver's pay rule carries their classification, which may change after a
// statement is posted: the posted one stands, so it is left out of the hash.
const hashedRule = (rule: string | null) => (rule?.startsWith("driver_pay.") ? "driver_pay" : rule);

export function signatureOf(lines: MovementLine[]): string {
  const parts = lines
    .filter((l) => l.cents !== 0)
    .map((l) =>
      JSON.stringify([
        hashedRule(l.rule),
        l.cents,
        l.basis,
        l.customerId ?? null,
        l.driverId ?? null,
        l.truckId ?? null,
        l.trailerId ?? null,
        l.tripId ?? null,
        l.loadId ?? null,
        l.factorId ?? null,
        ...(l.vendorId ? [l.vendorId] : []),
        ...(l.accountId ? [l.accountId] : []),
      ]),
    );
  return createHash("sha256").update(parts.join("\n")).digest("hex");
}

export type SourceRef = { kind: SourceKind; id: string };

const imbalance = (lines: MovementLine[]) =>
  (["accrual", "cash"] as const).some(
    (basis) =>
      lines.filter((l) => l.basis === "both" || l.basis === basis).reduce((a, l) => a + l.cents, 0) !== 0,
  );

// Makes the ledger match these movements for one record: what is posted and
// still right stays, the rest is reversed, and what is missing is posted. A
// day already closed is written on the first open day (AC9).
async function reconcile(
  tx: Tx,
  book: BookRow,
  rules: RuleSet,
  sources: Array<{ ref: SourceRef; movements: Movement[] }>,
): Promise<number> {
  if (!sources.length) return 0;
  const live = await tx
    .select()
    .from(ledgerEntry)
    .where(
      and(
        inArray(
          ledgerEntry.sourceId,
          sources.map((s) => s.ref.id),
        ),
        eq(ledgerEntry.kind, "posted"),
        standing("ledger_entry"),
      ),
    )
    .orderBy(asc(ledgerEntry.number));
  const lines = await linesOf(
    tx,
    live.map((e) => e.id),
  );
  const closed = (day: string) => book.closedThrough !== null && day <= book.closedThrough;
  const open = (day: string) => (closed(day) ? dayAfter(book.closedThrough as string) : day);
  const liveOf = new Map<string, EntryRow[]>();
  for (const e of live) {
    const key = `${e.sourceKind}:${e.sourceId}`;
    liveOf.set(key, [...(liveOf.get(key) ?? []), e]);
  }
  const out: NewEntry[] = [];
  for (const { ref, movements } of sources) {
    // Two entries can stand for one movement for a moment, when a reopened
    // month gives back one whose record has moved since: one stays at most.
    const standingNow = new Set(liveOf.get(`${ref.kind}:${ref.id}`) ?? []);
    for (const m of movements) {
      const mine = m.lines.filter((l) => l.cents !== 0);
      if (!mine.length) continue;
      if (imbalance(mine)) throw new Error(`${ref.kind} ${ref.id}: ${m.key} does not balance`);
      const signature = signatureOf(mine);
      const kept = [...standingNow].find(
        (e) =>
          e.movement === m.key &&
          e.signature === signature &&
          e.belongsOn === m.on &&
          // Rules may have moved since; a closed day keeps the account it had.
          (closed(e.belongsOn) ||
            (lines.get(e.id) ?? []).every(
              (l, i) =>
                !l.ruleKey ||
                !isRuleKey(l.ruleKey) ||
                // The same lines in the same order: the signature says so.
                rules.accountFor(l.ruleKey, mine[i]?.asOf ?? m.on) === l.accountId,
            )),
      );
      if (kept) {
        standingNow.delete(kept);
        continue;
      }
      out.push({
        kind: "posted",
        entryOn: open(m.on),
        belongsOn: m.on,
        memo: m.memo.slice(0, 500),
        sourceKind: ref.kind,
        sourceId: ref.id,
        movement: m.key,
        signature,
        lines: mine.map(({ rule, asOf, ...l }) => ({
          ...l,
          ruleKey: rule,
          accountId: l.accountId ?? rules.accountFor(rule as RuleKey, asOf ?? m.on),
        })),
      });
    }
    // What is left no longer holds, or was replaced above. Reversals come first.
    const undo = [...standingNow].map((e) => reversalOf(e, lines.get(e.id) ?? [], open(e.entryOn)));
    if (undo.length) out.unshift(...undo);
  }
  await appendEntries(tx, out);
  return out.length;
}

// Posts one record's movements given by the caller: a close's accruals.
export async function postMovements(tx: Tx, book: BookRow, ref: SourceRef, movements: Movement[]) {
  return reconcile(tx, book, await loadRules(tx), [{ ref, movements }]);
}

// After a month is reopened: changes that had to wait for the day after it go
// back to their own days. What was posted late is undone where it stands, and
// its records are posted again (AC9).
export async function redateLate(tx: Tx, book: BookRow): Promise<void> {
  const firstOpen = book.closedThrough ? dayAfter(book.closedThrough) : FIRST_DAY;
  const refs = new Map<string, SourceRef>();
  // Reversals first: what they undid counts again, and may itself be late.
  for (const kind of ["reversal", "posted"] as const) {
    const due =
      kind === "posted"
        ? sql`${ledgerEntry.belongsOn}`
        : sql`(select o.entry_on from ledger_entry o where o.id = ${ledgerEntry}.reverses_id)`;
    const late = await tx
      .select()
      .from(ledgerEntry)
      .where(
        and(
          eq(ledgerEntry.kind, kind),
          sql`${ledgerEntry.sourceKind} <> 'accounting_close'`,
          sql`${ledgerEntry.entryOn} > greatest(${due}, ${firstOpen}::date)`,
          standing("ledger_entry"),
          // A reversal of a reversal stays: it was made by an earlier reopening.
          kind === "posted"
            ? undefined
            : sql`(select o.kind from ledger_entry o where o.id = ${ledgerEntry}.reverses_id) = 'posted'`,
        ),
      )
      .orderBy(asc(ledgerEntry.number));
    if (!late.length) continue;
    const own = await linesOf(
      tx,
      late.map((e) => e.id),
    );
    await appendEntries(
      tx,
      late.map((e) => reversalOf(e, own.get(e.id) ?? [], e.entryOn)),
    );
    for (const e of late) {
      refs.set(`${e.sourceKind}:${e.sourceId}`, {
        kind: e.sourceKind as SourceKind,
        id: e.sourceId as string,
      });
    }
  }
  const all = [...refs.values()];
  for (let i = 0; i < all.length; i += BATCH) await syncSources(tx, book, all.slice(i, i + BATCH));
}
const FIRST_DAY = "0001-01-01";
// Records read and posted at a time.
const BATCH = 200;

// Reads these records and brings the ledger level with them.
export async function syncSources(tx: Tx, book: BookRow, refs: SourceRef[]): Promise<number> {
  const rules = await loadRules(tx);
  const zone = await fleetZone(tx);
  const dayOf = (at: Date) => dayIn(at, zone);
  const before = dayAfter(book.startsOn, -1);
  const sources: Array<{ ref: SourceRef; movements: Movement[] }> = [];
  for (const kind of SOURCE_KINDS) {
    if (kind === "accounting_close") continue;
    const ids = [...new Set(refs.filter((r) => r.kind === kind).map((r) => r.id))];
    const found = await movementsOf(tx, kind, ids, dayOf);
    for (const id of ids) {
      sources.push({ ref: { kind, id }, movements: atOpening(found.get(id) ?? [], book.startsOn, before) });
    }
  }
  return reconcile(tx, book, rules, sources);
}

// ---- the queue ----

const RETRY_FAILED_MS = 60 * 60_000;

type Taken = { id: number; sourceKind: string; sourceId: string };

// The next changed records, taken off the queue. One that failed is tried
// again after an hour, unless `fresh`.
async function take(tx: Tx, only?: Taken, fresh = false): Promise<Taken[]> {
  const untried = isNull(ledgerDirty.failedAt);
  const due = fresh ? untried : or(untried, lt(ledgerDirty.failedAt, new Date(Date.now() - RETRY_FAILED_MS)));
  const rows = await tx
    .select({ id: ledgerDirty.id, sourceKind: ledgerDirty.sourceKind, sourceId: ledgerDirty.sourceId })
    .from(ledgerDirty)
    .where(only ? eq(ledgerDirty.id, only.id) : due)
    .orderBy(asc(ledgerDirty.id))
    .limit(BATCH)
    .for("update", { skipLocked: true });
  if (!rows.length) return rows;
  // Every other mark on the same records goes too, earlier failures included:
  // each is read once, after this, as it is now.
  await tx.delete(ledgerDirty).where(
    inArray(
      ledgerDirty.sourceId,
      rows.map((r) => r.sourceId),
    ),
  );
  return rows;
}

const refsOf = (rows: Taken[]): SourceRef[] =>
  rows.map((r) => ({ kind: r.sourceKind as SourceKind, id: r.sourceId }));

// Posts every changed record in the caller's transaction, which holds the
// ledger lock, and says how many. One that cannot be posted fails the transaction.
export async function drainWithin(tx: Tx, book: BookRow): Promise<number> {
  for (let done = 0; ; ) {
    const rows = await take(tx, undefined, true);
    if (!rows.length) return done;
    done += rows.length;
    await syncSources(tx, book, refsOf(rows));
  }
}

const READ_COMMITTED = { isolationLevel: "read committed" } as const;

// Posts what is waiting, a batch a transaction, up to `batches`. A batch that
// fails is done again a record at a time, and the record at fault is set aside
// with its error, to be tried again an hour later: one bad record never holds
// up the rest. True when nothing is left to do now.
export async function drain(db: Db, batches = Number.POSITIVE_INFINITY): Promise<boolean> {
  for (let i = 0; i < batches; i++) {
    let seen: Taken[] = [];
    try {
      const n = await db.transaction(async (tx) => {
        await lockLedger(tx);
        const book = await findBook(tx);
        if (!book) return 0;
        seen = await take(tx);
        if (seen.length) await syncSources(tx, book, refsOf(seen));
        return seen.length;
      }, READ_COMMITTED);
      if (n === 0) return true;
    } catch (err) {
      if (!seen.length) throw err;
      const once = new Map(seen.map((r) => [`${r.sourceKind}:${r.sourceId}`, r]));
      for (const row of once.values()) await drainOne(db, row);
    }
  }
  return false;
}

async function drainOne(db: Db, row: Taken): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await lockLedger(tx);
      const book = await findBook(tx);
      const rows = book ? await take(tx, row) : [];
      if (book && rows.length) await syncSources(tx, book, refsOf(rows));
    }, READ_COMMITTED);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`accounting: ${row.sourceKind} ${row.sourceId} could not be posted:`, err);
    await db
      .update(ledgerDirty)
      .set({ error: message.slice(0, 500), failedAt: new Date() })
      .where(eq(ledgerDirty.id, row.id));
    await db
      .delete(ledgerDirty)
      .where(
        and(
          eq(ledgerDirty.sourceId, row.sourceId),
          eq(ledgerDirty.sourceKind, row.sourceKind),
          lt(ledgerDirty.id, row.id),
        ),
      );
  }
}

// During an upgrade, a server from before carriers' statements takes their
// marks off the queue without posting them, and posts their payments to the
// bank. One from before payments to drivers outside statements takes theirs off
// too. So those of the last days are looked at again now and then; what is
// posted already stays as it is.
export async function markStatements(db: Pick<Tx, "execute">): Promise<void> {
  await db.execute(sql`
    with recent as (
      select s.id from carrier_statement s
      where s.recorded_at is not null and not s.history_only and s.updated_at > now() - interval '3 days'
        and exists (select 1 from accounting_book)
    )
    insert into ledger_dirty (source_kind, source_id)
    select 'carrier_statement', r.id from recent r
    union all
    select 'payment', p.id from payment p join recent r on r.id = p.carrier_statement_id
    union all
    select 'expense', c.expense_id from carrier_statement_expense c join recent r on r.id = c.statement_id
    where c.made and c.expense_id is not null
    union all
    select 'driver_reimbursement', d.id from driver_reimbursement d
    where d.in_books and greatest(d.created_at, d.undone_at) > now() - interval '3 days'
      and exists (select 1 from accounting_book)`);
}

export async function pendingCounts(db: Pick<Tx, "select">): Promise<{ waiting: number; failed: number }> {
  const [row] = await db
    .select({
      waiting: sql<number>`(count(*) filter (where ${ledgerDirty.failedAt} is null))::int`,
      failed: sql<number>`(count(*) filter (where ${ledgerDirty.failedAt} is not null))::int`,
    })
    .from(ledgerDirty);
  return { waiting: row?.waiting ?? 0, failed: row?.failed ?? 0 };
}

export const failures = (db: Pick<Tx, "select">) =>
  db.select().from(ledgerDirty).where(isNotNull(ledgerDirty.failedAt)).orderBy(asc(ledgerDirty.id)).limit(50);
