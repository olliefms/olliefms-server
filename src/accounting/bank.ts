import { and, asc, desc, eq, gte, ilike, inArray, isNull, lt, lte, ne, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  type BankAccountKind,
  type BankCsvFormat,
  bankAccount,
  bankImport,
  bankLine,
  bankMatch,
  bankMatchItem,
  bankReconciliation,
  ledgerAccount,
  type OutstandingItem,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { accountingState } from "../http/problems.js";
import { cents } from "../loads/store.js";
import { fingerprints, type StatementLine } from "./bankCsv.js";
import { gist, groupBy, type Item, type Suggestion, suggest } from "./bankSuggest.js";
import { dayAfter, drainWithin } from "./post.js";
import {
  type AccountRow,
  createManualEntry,
  type Dimension,
  findEntry,
  linkUnavailable,
  lockedBook,
  reverseManualEntry,
} from "./store.js";

// Bank and card accounts against their statements (decisions BK1 to BK4,
// docs/STATE_MACHINES.md section 50). Locks: the ledger, then the bank account.
//
// What the books have on an account is counted in items, not entries: one
// movement of a record with every correction of it, or one manual entry with
// its reversal. So a match stands when the record behind it is changed, and
// what the change is worth is left over as an item the bank has not seen.

export const BANK_ACCOUNT_KIND = "bank_account" as const;
export const BANK_RECONCILIATION_KIND = "bank_reconciliation" as const;

export type BankAccountRow = typeof bankAccount.$inferSelect;
export type BankAccountRecord = BankAccountRow & { account: AccountRow };
export type ImportRow = typeof bankImport.$inferSelect;
export type LineRow = typeof bankLine.$inferSelect;
export type MatchRow = typeof bankMatch.$inferSelect;
export type MatchItemRow = typeof bankMatchItem.$inferSelect;
export type ReconciliationRow = typeof bankReconciliation.$inferSelect;
type Read = Pick<Tx, "select" | "execute">;

const emit = (
  tx: Tx,
  actor: SignedIn,
  kind: typeof BANK_ACCOUNT_KIND | typeof BANK_RECONCILIATION_KIND,
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${kind}.${type}`, entityKind: kind, entityId: id, actor, payload });
const dollars = (n: number) => (n / 100).toFixed(2);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const chunks = <T>(xs: T[], n: number) =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

// ---- accounts ----

export type BankAccountInput = {
  accountId: string;
  kind: BankAccountKind;
  institution?: string | null | undefined;
  last4?: string | null | undefined;
};

const records = (db: Read, where?: SQL) =>
  db
    .select({ b: bankAccount, account: ledgerAccount })
    .from(bankAccount)
    .innerJoin(ledgerAccount, eq(ledgerAccount.id, bankAccount.accountId))
    .where(where)
    .orderBy(sql`lower(${ledgerAccount.number})`)
    .then((rows) => rows.map((r): BankAccountRecord => ({ ...r.b, account: r.account })));

export const listBankAccounts = (db: Read, archived: "false" | "true" | "any") =>
  records(
    db,
    archived === "any"
      ? undefined
      : archived === "true"
        ? sql`${bankAccount.archivedAt} is not null`
        : isNull(bankAccount.archivedAt),
  );
export const findBankAccount = async (db: Read, id: string): Promise<BankAccountRecord | undefined> =>
  (await records(db, eq(bankAccount.id, id)))[0];

// The account, with the ledger up to date and nothing else writing to either.
async function locked(tx: Tx, id: string): Promise<BankAccountRecord | undefined> {
  const book = await lockedBook(tx);
  await drainWithin(tx, book);
  await tx.select({ id: bankAccount.id }).from(bankAccount).where(eq(bankAccount.id, id)).for("update");
  return findBankAccount(tx, id);
}

export async function createBankAccount(
  tx: Tx,
  actor: SignedIn,
  input: BankAccountInput,
): Promise<BankAccountRecord> {
  await lockedBook(tx);
  const [account] = await tx.select().from(ledgerAccount).where(eq(ledgerAccount.id, input.accountId));
  if (!account || account.archivedAt) {
    throw linkUnavailable("accountId", "No such account, or it is archived");
  }
  if (account.control) throw accountingState("That account follows other records; it is not a bank account");
  if (account.type !== "asset" && account.type !== "liability") {
    throw accountingState("A bank or card account is an asset or a liability in the books");
  }
  const [row] = await tx
    .insert(bankAccount)
    .values({
      accountId: account.id,
      kind: input.kind,
      institution: input.institution ?? null,
      last4: input.last4 ?? null,
      createdBy: actor.principalId,
    })
    .returning()
    .catch((err) => {
      if (pgErrorOf(err).code === UNIQUE_VIOLATION) {
        throw accountingState("That ledger account is a bank account here already");
      }
      throw err;
    });
  if (!row) throw new Error("bank_account insert returned no row");
  await emit(tx, actor, BANK_ACCOUNT_KIND, "created", row.id, { accountId: account.id, kind: row.kind });
  return { ...row, account };
}

export async function updateBankAccount(
  tx: Tx,
  actor: SignedIn,
  id: string,
  {
    archived,
    ...input
  }: {
    kind?: BankAccountKind | undefined;
    institution?: string | null | undefined;
    last4?: string | null | undefined;
    archived?: boolean | undefined;
  },
): Promise<BankAccountRecord | undefined> {
  await lockedBook(tx);
  await tx.select({ id: bankAccount.id }).from(bankAccount).where(eq(bankAccount.id, id)).for("update");
  const before = await findBankAccount(tx, id);
  if (!before) return undefined;
  if (archived === false && before.archivedAt && before.account.archivedAt) {
    throw accountingState("Its account in the ledger is archived; bring that back first");
  }
  await tx
    .update(bankAccount)
    .set({
      ...input,
      ...(archived === undefined ? {} : { archivedAt: archived ? (before.archivedAt ?? new Date()) : null }),
      updatedAt: new Date(),
    })
    .where(eq(bankAccount.id, id));
  const after = (await findBankAccount(tx, id)) as BankAccountRecord;
  const changed = [
    ...(["kind", "institution", "last4"] as const).filter((k) => before[k] !== after[k]),
    ...((before.archivedAt === null) === (after.archivedAt === null) ? [] : ["archived"]),
  ];
  if (changed.length) {
    await emit(
      tx,
      actor,
      BANK_ACCOUNT_KIND,
      "updated",
      id,
      changePayload(BANK_ACCOUNT_KIND, before, after, changed),
    );
  }
  return after;
}

const live = (row: BankAccountRecord) => {
  if (row.archivedAt) throw accountingState("This bank account is archived");
  return row;
};

// ---- statement lines ----

export type Loaded = { added: number; known: number; reconciled: number };

// Which lines are new: not there already, and after the last day reconciled,
// which was proved complete.
export async function sortOut(db: Read, row: BankAccountRow, lines: StatementLine[]) {
  const marks = fingerprints(lines);
  const there = new Set<string>();
  for (const part of chunks(marks, 5000)) {
    const rows = await db
      .select({ f: bankLine.fingerprint })
      .from(bankLine)
      .where(and(eq(bankLine.bankAccountId, row.id), inArray(bankLine.fingerprint, part)));
    for (const r of rows) there.add(r.f);
  }
  const all = lines.map((l, i) => ({ ...l, fingerprint: marks[i] as string }));
  const unknown = all.filter((l) => !there.has(l.fingerprint));
  const fresh = unknown.filter((l) => !row.reconciledThrough || l.postedOn > row.reconciledThrough);
  return {
    fresh,
    counts: {
      added: fresh.length,
      known: all.length - unknown.length,
      reconciled: unknown.length - fresh.length,
    } satisfies Loaded,
  };
}
export async function importLines(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: { name?: string | null | undefined; lines: StatementLine[]; format?: BankCsvFormat | undefined },
): Promise<ImportRow | undefined> {
  await lockedBook(tx);
  await tx.select({ id: bankAccount.id }).from(bankAccount).where(eq(bankAccount.id, id)).for("update");
  const found = await findBankAccount(tx, id);
  if (!found) return undefined;
  const row = live(found);
  const { fresh, counts } = await sortOut(tx, row, input.lines);
  const [batch] = await tx
    .insert(bankImport)
    .values({ bankAccountId: id, name: input.name ?? null, ...counts, createdBy: actor.principalId })
    .returning();
  if (!batch) throw new Error("bank_import insert returned no row");
  for (const part of chunks(fresh, 2000)) {
    await tx.insert(bankLine).values(
      part.map((l) => ({
        bankAccountId: id,
        importId: batch.id,
        postedOn: l.postedOn,
        amount: dollars(l.cents),
        description: l.description,
        reference: l.reference,
        fingerprint: l.fingerprint,
      })),
    );
  }
  if (input.format) {
    await tx.update(bankAccount).set({ csvFormat: input.format }).where(eq(bankAccount.id, id));
  }
  await emit(tx, actor, BANK_ACCOUNT_KIND, "imported", id, { importId: batch.id, ...counts });
  return batch;
}

export async function listImports(db: Read, id: string, q: Paging & { before?: string | undefined }) {
  const filters = eq(bankImport.bankAccountId, id);
  const rows = await db
    .select()
    .from(bankImport)
    .where(and(filters, q.before ? lt(bankImport.id, q.before) : undefined))
    .orderBy(desc(bankImport.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, bankImport, filters) };
}

// Takes a file back out: the wrong account's, or read with the wrong columns.
export async function undoImport(tx: Tx, actor: SignedIn, importId: string): Promise<ImportRow | undefined> {
  const [found] = await tx.select().from(bankImport).where(eq(bankImport.id, importId));
  if (!found) return undefined;
  await lockedBook(tx);
  const [row] = await tx
    .select()
    .from(bankAccount)
    .where(eq(bankAccount.id, found.bankAccountId))
    .for("update");
  const [batch] = await tx.select().from(bankImport).where(eq(bankImport.id, importId));
  if (!batch) return undefined;
  const [held] = await tx
    .select({
      matched: sql<number>`(count(*) filter (where exists
        (select 1 from bank_match m where m.bank_line_id = ${bankLine}.id)))::int`,
      proved: sql<number>`(count(*) filter (where ${bankLine.postedOn} <= ${row?.reconciledThrough ?? null}::date))::int`,
    })
    .from(bankLine)
    .where(eq(bankLine.importId, importId));
  if (held?.matched) {
    throw accountingState(`${held.matched} of its lines are matched; undo those matches first`);
  }
  if (held?.proved) throw accountingState("Some of its lines are in days already reconciled");
  await tx.delete(bankLine).where(eq(bankLine.importId, importId));
  await tx.delete(bankImport).where(eq(bankImport.id, importId));
  await emit(tx, actor, BANK_ACCOUNT_KIND, "import_undone", batch.bankAccountId, {
    importId,
    removed: batch.added,
  });
  return batch;
}

export const LINE_STATUSES = ["open", "matched", "ignored"] as const;
export type LineStatus = (typeof LINE_STATUSES)[number];
export type LineRecord = LineRow & { match: MatchRecord | null };
export type MatchRecord = MatchRow & { items: MatchItemRow[] };

const unmatched = sql`not exists (select 1 from bank_match m where m.bank_line_id = ${bankLine}.id)`;
const like = (q: string) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;

async function wholeMatches(db: Read, rows: MatchRow[]): Promise<MatchRecord[]> {
  if (!rows.length) return [];
  const items = await db
    .select()
    .from(bankMatchItem)
    .where(
      inArray(
        bankMatchItem.matchId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(asc(bankMatchItem.matchId), asc(bankMatchItem.position));
  const by = groupBy(items, (i) => i.matchId);
  return rows.map((r) => ({ ...r, items: by.get(r.id) ?? [] }));
}

async function wholeLines(db: Read, rows: LineRow[]): Promise<LineRecord[]> {
  if (!rows.length) return [];
  const matches = await wholeMatches(
    db,
    await db
      .select()
      .from(bankMatch)
      .where(
        inArray(
          bankMatch.bankLineId,
          rows.map((r) => r.id),
        ),
      ),
  );
  const by = new Map(matches.map((m) => [m.bankLineId, m]));
  return rows.map((r) => ({ ...r, match: by.get(r.id) ?? null }));
}

export async function listLines(
  db: Read,
  id: string,
  q: Paging & {
    after?: { on: string; id: string } | undefined;
    status?: LineStatus | undefined;
    from?: string | undefined;
    to?: string | undefined;
    q?: string | undefined;
  },
): Promise<Listed<LineRecord>> {
  const status: Record<LineStatus, SQL | undefined> = {
    open: and(isNull(bankLine.ignoredAt), unmatched),
    matched: sql`not (${unmatched})`,
    ignored: sql`${bankLine.ignoredAt} is not null`,
  };
  const filters = and(
    eq(bankLine.bankAccountId, id),
    q.status ? status[q.status] : undefined,
    q.from ? gte(bankLine.postedOn, q.from) : undefined,
    q.to ? lte(bankLine.postedOn, q.to) : undefined,
    q.q ? or(ilike(bankLine.description, like(q.q)), ilike(bankLine.reference, like(q.q))) : undefined,
  );
  const rows = await db
    .select()
    .from(bankLine)
    .where(
      and(
        filters,
        q.after
          ? sql`(${bankLine.postedOn}, ${bankLine.id}) > (${q.after.on}::date, ${q.after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(asc(bankLine.postedOn), asc(bankLine.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await wholeLines(db, rows), total: await countOf(db, q, bankLine, filters) };
}

const proved = (row: BankAccountRow, on: string) => {
  if (row.reconciledThrough && on <= row.reconciledThrough) {
    throw accountingState(
      `This account is reconciled through ${row.reconciledThrough}; reopen that reconciliation first`,
    );
  }
};

// A line that is not the bank's to prove, such as one the bank sent twice.
export async function ignoreLine(
  tx: Tx,
  actor: SignedIn,
  lineId: string,
  reason: string | null,
): Promise<LineRecord | undefined> {
  const [found] = await tx.select().from(bankLine).where(eq(bankLine.id, lineId));
  if (!found) return undefined;
  await lockedBook(tx);
  const [row] = await tx
    .select()
    .from(bankAccount)
    .where(eq(bankAccount.id, found.bankAccountId))
    .for("update");
  const [line] = await wholeLines(tx, await tx.select().from(bankLine).where(eq(bankLine.id, lineId)));
  if (!line || !row) return undefined;
  if (line.match) throw accountingState("The line is matched; undo the match first");
  if ((line.ignoredAt === null) === (reason === null) && line.ignoreReason === reason) return line;
  proved(row, line.postedOn);
  const [after] = await tx
    .update(bankLine)
    .set(
      reason === null
        ? { ignoredAt: null, ignoredBy: null, ignoreReason: null }
        : { ignoredAt: new Date(), ignoredBy: actor.principalId, ignoreReason: reason },
    )
    .where(eq(bankLine.id, lineId))
    .returning();
  await emit(tx, actor, BANK_ACCOUNT_KIND, reason === null ? "line_restored" : "line_ignored", row.id, {
    lineId,
    amount: Number(line.amount),
    ...(reason === null ? {} : { reason }),
  });
  return { ...(after as LineRow), match: null };
}

// ---- what the books have ----

const ITEM = sql.raw(`case when e.source_id is null then 'entry:' || coalesce(e.reverses_id, e.id)::text
  else e.source_kind || ':' || e.source_id::text || ':' || e.movement end`);
// The day no one passes: an item's whole life.
const EVER = "9999-12-31";

// Items of the account the bank has not seen all of by the end of a day.
export async function outstanding(
  db: Read,
  row: BankAccountRow,
  through: string = EVER,
  only?: string[],
): Promise<Item[]> {
  const names = only ? sql`${sql.param(only)}::text[]` : undefined;
  const res = await db.execute(sql`
    with booked as (
      select ${ITEM} as item,
        coalesce(sum(l.amount) filter (where e.entry_on <= ${through}::date), 0) as n, sum(l.amount) as ever,
        (array_agg(e.belongs_on::text order by e.kind = 'reversal', e.number desc))[1] as on_day,
        (array_agg(e.memo order by e.kind = 'reversal', e.number desc))[1] as memo,
        (array_agg(e.source_kind))[1] as source_kind, (array_agg(e.source_id::text))[1] as source_id
      from ledger_line l join ledger_entry e on e.id = l.entry_id
      where l.account_id = ${row.accountId} and l.basis in ('both', 'accrual')
      group by 1
    ), seen as (
      select i.item, coalesce(sum(i.amount) filter (where m.cleared_on <= ${through}::date), 0) as n,
        (array_agg(i.booked order by m.id))[1] as booked
      from bank_match_item i join bank_match m on m.id = i.match_id
      where m.bank_account_id = ${row.id}
      group by 1
    )
    select b.item, b.on_day, b.memo, b.source_kind, b.source_id, b.n::text as booked, b.ever::text as ever,
      coalesce(s.n, 0)::text as seen, (b.ever - coalesce(s.booked, b.ever))::text as changed
    from booked b left join seen s on s.item = b.item
    where ${names ? sql`b.item = any(${names})` : sql`b.n <> coalesce(s.n, 0)`}
    order by b.on_day, b.item`);
  return (res.rows as Array<Record<string, string | null>>).map((r) => {
    const booked = cents(r.booked as string);
    const cleared = cents(r.seen as string);
    return {
      item: r.item as string,
      on: r.on_day as string,
      memo: r.memo as string,
      source: r.source_kind && r.source_id ? { kind: r.source_kind, id: r.source_id } : null,
      booked,
      cleared,
      left: booked - cleared,
      changedBy: cents(r.changed as string),
      ever: cents(r.ever as string),
    };
  });
}

// ---- matching (BK3) ----

export type ItemInput = { item: string; amount?: number | undefined };
export type DifferenceInput = {
  accountId: string;
  memo?: string | undefined;
} & { [K in Dimension]?: string | null | undefined };
export type MatchInput = {
  lineId: string;
  items: ItemInput[];
  difference?: DifferenceInput | undefined;
};

// What each named item takes, checked against what is left of it.
function taken(given: ItemInput[], items: Map<string, Item>) {
  return given.map((g) => {
    const it = items.get(g.item);
    if (!it) throw linkUnavailable("items", `No such item on this account: ${g.item}`);
    const n = g.amount === undefined ? it.left : Math.round(g.amount * 100);
    if (it.left === 0) throw accountingState(`"${it.memo}" is matched already`, { item: g.item });
    if (Math.sign(n) !== Math.sign(it.left) || Math.abs(n) > Math.abs(it.left)) {
      throw accountingState(`"${it.memo}" has $${dollars(it.left)} left to match`, {
        item: g.item,
        left: it.left / 100,
      });
    }
    // The same item may go to another line in the same request.
    it.left -= n;
    return { item: g.item, cents: n, on: it.on, memo: it.memo, booked: it.ever };
  });
}

async function writeMatch(
  tx: Tx,
  actor: SignedIn,
  values: { bankAccountId: string; bankLineId?: string; clearedOn: string; entryId?: string | null },
  items: ReturnType<typeof taken>,
): Promise<string> {
  const [match] = await tx
    .insert(bankMatch)
    .values({ ...values, createdBy: actor.principalId })
    .returning();
  if (!match) throw new Error("bank_match insert returned no row");
  for (const [p, part] of chunks(items, 2000).entries()) {
    await tx.insert(bankMatchItem).values(
      part.map((i, n) => ({
        matchId: match.id,
        position: p * 2000 + n + 1,
        item: i.item,
        amount: dollars(i.cents),
        booked: dollars(i.booked),
        itemOn: i.on,
        memo: i.memo,
      })),
    );
  }
  return match.id;
}

export async function matchLines(
  tx: Tx,
  actor: SignedIn,
  id: string,
  matches: MatchInput[],
): Promise<LineRecord[] | undefined> {
  const found = await locked(tx, id);
  if (!found) return undefined;
  const row = live(found);
  const book = await lockedBook(tx);
  const ids = matches.map((m) => m.lineId);
  const lines = new Map(
    (
      await wholeLines(
        tx,
        await tx
          .select()
          .from(bankLine)
          .where(and(eq(bankLine.bankAccountId, id), inArray(bankLine.id, ids))),
      )
    ).map((l) => [l.id, l]),
  );
  const names = [...new Set(matches.flatMap((m) => m.items.map((i) => i.item)))];
  const items = new Map((await outstanding(tx, row, EVER, names)).map((i) => [i.item, i]));
  for (const [i, m] of matches.entries()) {
    const line = lines.get(m.lineId);
    if (!line) throw linkUnavailable(`matches.${i}.lineId`, "No such line on this account");
    if (line.match) throw accountingState("The line is matched already", { lineId: line.id });
    if (line.ignoredAt) throw accountingState("The line is ignored; restore it first", { lineId: line.id });
    proved(row, line.postedOn);
    const parts = taken(m.items, items);
    const rest = cents(line.amount) - sum(parts.map((p) => p.cents));
    let entryId: string | null = null;
    if (rest !== 0) {
      if (!m.difference) {
        throw accountingState(
          `The line is $${dollars(cents(line.amount))} and the items come to $${dollars(cents(line.amount) - rest)}; ` +
            "name an account for the difference",
          { lineId: line.id, difference: rest / 100 },
        );
      }
      const { accountId, memo, ...dims } = m.difference;
      if (accountId === row.accountId) {
        throw linkUnavailable(`matches.${i}.difference.accountId`, "Name another account than this one");
      }
      const entry = await createManualEntry(tx, actor, {
        // The bank's day, or the first one open after it.
        entryOn:
          book.closedThrough && line.postedOn <= book.closedThrough
            ? dayAfter(book.closedThrough)
            : line.postedOn,
        memo: memo ?? line.description,
        basis: "both",
        lines: [
          { accountId: row.accountId, cents: rest, description: line.reference },
          { accountId, cents: -rest, ...dims },
        ],
      });
      entryId = entry.id;
      parts.push({
        item: `entry:${entry.id}`,
        cents: rest,
        on: entry.entryOn,
        memo: entry.memo,
        booked: rest,
      });
    } else if (m.difference) {
      throw accountingState("The items come to the line's amount: there is no difference to post", {
        lineId: line.id,
      });
    }
    await writeMatch(
      tx,
      actor,
      { bankAccountId: id, bankLineId: line.id, clearedOn: line.postedOn, entryId },
      parts,
    );
  }
  await emit(tx, actor, BANK_ACCOUNT_KIND, "matched", id, { lines: matches.length });
  const after = await wholeLines(tx, await tx.select().from(bankLine).where(inArray(bankLine.id, ids)));
  return ids.map((x) => after.find((l) => l.id === x) as LineRecord);
}

// Ticks items off by hand, with no line: from a paper statement, or all that
// the bank had seen before the first file.
export async function clearItems(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: {
    clearedOn: string;
    items?: ItemInput[] | undefined;
    except?: string[] | undefined;
  },
): Promise<MatchRecord | undefined> {
  const found = await locked(tx, id);
  if (!found) return undefined;
  const row = live(found);
  proved(row, input.clearedOn);
  let parts: ReturnType<typeof taken>;
  if (input.items) {
    const names = input.items.map((i) => i.item);
    parts = taken(input.items, new Map((await outstanding(tx, row, EVER, names)).map((i) => [i.item, i])));
  } else {
    const but = new Set(input.except ?? []);
    const all = await outstanding(tx, row, input.clearedOn);
    const unknown = [...but].find((x) => !all.some((i) => i.item === x));
    if (unknown) throw linkUnavailable("except", `Not outstanding on that day: ${unknown}`);
    // What was matched on a later day, or taken back since, is not left to take.
    const still = new Map((await outstanding(tx, row)).map((i) => [i.item, i.left]));
    parts = all.flatMap((i) => {
      const left = still.get(i.item) ?? 0;
      if (but.has(i.item) || Math.sign(left) !== Math.sign(i.left)) return [];
      const n = Math.sign(left) * Math.min(Math.abs(left), Math.abs(i.left));
      return [{ item: i.item, cents: n, on: i.on, memo: i.memo, booked: i.ever }];
    });
  }
  if (!parts.length) throw accountingState("Nothing is outstanding on that day");
  const matchId = await writeMatch(tx, actor, { bankAccountId: id, clearedOn: input.clearedOn }, parts);
  await emit(tx, actor, BANK_ACCOUNT_KIND, "cleared", id, { matchId, items: parts.length });
  return findMatch(tx, matchId);
}

export async function findMatch(db: Read, id: string): Promise<MatchRecord | undefined> {
  return (await wholeMatches(db, await db.select().from(bankMatch).where(eq(bankMatch.id, id))))[0];
}

export async function listMatches(
  db: Read,
  id: string,
  q: Paging & {
    before?: string | undefined;
    reconciliationId?: string | undefined;
    byHand?: boolean | undefined;
  },
): Promise<Listed<MatchRecord>> {
  const filters = and(
    eq(bankMatch.bankAccountId, id),
    q.reconciliationId ? eq(bankMatch.reconciliationId, q.reconciliationId) : undefined,
    q.byHand ? isNull(bankMatch.bankLineId) : undefined,
  );
  const rows = await db
    .select()
    .from(bankMatch)
    .where(and(filters, q.before ? lt(bankMatch.id, q.before) : undefined))
    .orderBy(desc(bankMatch.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await wholeMatches(db, rows), total: await countOf(db, q, bankMatch, filters) };
}

// Takes a match back, with the entry written for its difference.
export async function undoMatch(tx: Tx, actor: SignedIn, matchId: string): Promise<MatchRecord | undefined> {
  const seen = await findMatch(tx, matchId);
  if (!seen) return undefined;
  await locked(tx, seen.bankAccountId);
  const match = await findMatch(tx, matchId);
  if (!match) return undefined;
  if (match.reconciliationId) {
    throw accountingState("The match is part of a reconciliation; reopen that first");
  }
  if (match.entryId) {
    // A transfer's other side: reversing the entry would take it back too.
    const [other] = await tx
      .select({ matchId: bankMatchItem.matchId })
      .from(bankMatchItem)
      .where(and(eq(bankMatchItem.item, `entry:${match.entryId}`), ne(bankMatchItem.matchId, matchId)));
    if (other) {
      throw accountingState("The entry written for this match is matched elsewhere; undo that match first", {
        matchId: other.matchId,
      });
    }
  }
  await tx.delete(bankMatchItem).where(eq(bankMatchItem.matchId, matchId));
  await tx.delete(bankMatch).where(eq(bankMatch.id, matchId));
  if (match.entryId && !(await findEntry(tx, match.entryId))?.reversedById) {
    await reverseManualEntry(tx, actor, match.entryId, {});
  }
  await emit(tx, actor, BANK_ACCOUNT_KIND, "unmatched", match.bankAccountId, {
    matchId,
    lineId: match.bankLineId,
  });
  return match;
}

// ---- suggestions ----

export async function suggestions(
  db: Read,
  row: BankAccountRow,
  q: { limit: number; after?: { on: string; id: string } | undefined; to?: string | undefined },
): Promise<Suggestion[]> {
  const { rows: lines } = await listLines(db, row.id, { ...q, status: "open" });
  if (!lines.length) return [];
  // Where lines went that the books had nothing for, latest first.
  const before = await db.execute(sql`
    select b.description, l.account_id
    from bank_match m join bank_line b on b.id = m.bank_line_id
    join ledger_line l on l.entry_id = m.entry_id and l.account_id <> ${row.accountId}
    join ledger_account a on a.id = l.account_id and a.archived_at is null and a.control is null
    where m.bank_account_id = ${row.id}
      and not exists (select 1 from bank_match_item i where i.match_id = m.id and i.position > 1)
    order by m.id desc limit 2000`);
  const history = new Map<string, string>();
  for (const r of before.rows as Array<{ description: string; account_id: string }>) {
    const g = gist(r.description);
    if (g && !history.has(g)) history.set(g, r.account_id);
  }
  const alike = await db.execute(sql`
    select ${bankLine.amount}::text as amount, count(*)::int as n from ${bankLine}
    where ${bankLine.bankAccountId} = ${row.id} and ${bankLine.ignoredAt} is null and ${unmatched}
      and ${bankLine.amount} = any(${sql.param([...new Set(lines.map((l) => l.amount))])}::numeric[])
    group by 1`);
  const rivals = new Map(
    (alike.rows as Array<{ amount: string; n: number }>).map((r) => [cents(r.amount), r.n]),
  );
  return suggest(lines, await outstanding(db, row), history, rivals);
}

// ---- reconciling (BK4) ----

export type Worksheet = {
  through: string;
  // In cents.
  bookBalance: number;
  clearedBalance: number;
  openLines: { count: number; amount: number };
  outstanding: Item[];
};

export async function worksheet(db: Read, row: BankAccountRow, through: string): Promise<Worksheet> {
  const res = await db.execute(sql`
    select
      (select coalesce(sum(l.amount), 0) from ledger_line l join ledger_entry e on e.id = l.entry_id
        where l.account_id = ${row.accountId} and l.basis in ('both', 'accrual') and e.entry_on <= ${through}::date)::text as book,
      (select coalesce(sum(i.amount), 0) from bank_match_item i join bank_match m on m.id = i.match_id
        where m.bank_account_id = ${row.id} and m.cleared_on <= ${through}::date)::text as cleared,
      (select count(*) from ${bankLine} where ${bankLine.bankAccountId} = ${row.id}
        and ${bankLine.postedOn} <= ${through}::date and ${bankLine.ignoredAt} is null and ${unmatched})::int as open_count,
      (select coalesce(sum(${bankLine.amount}), 0) from ${bankLine} where ${bankLine.bankAccountId} = ${row.id}
        and ${bankLine.postedOn} <= ${through}::date and ${bankLine.ignoredAt} is null and ${unmatched})::text as open_amount`);
  const r = res.rows[0] as { book: string; cleared: string; open_count: number; open_amount: string };
  return {
    through,
    bookBalance: cents(r.book),
    clearedBalance: cents(r.cleared),
    openLines: { count: r.open_count, amount: cents(r.open_amount) },
    outstanding: await outstanding(db, row, through),
  };
}

export async function reconcile(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: { through: string; statementBalance: number; note?: string | null | undefined },
  today: string,
): Promise<ReconciliationRow | undefined> {
  const found = await locked(tx, id);
  if (!found) return undefined;
  const row = live(found);
  proved(row, input.through);
  if (input.through > today) throw accountingState("The statement's last day has not come yet");
  const sheet = await worksheet(tx, row, input.through);
  if (sheet.openLines.count) {
    throw accountingState(
      `${sheet.openLines.count} lines of the statement up to ${input.through} are not matched yet`,
      { openLines: sheet.openLines.count },
    );
  }
  const difference = Math.round(input.statementBalance * 100) - sheet.clearedBalance;
  if (difference !== 0) {
    throw accountingState(
      `The statement says $${dollars(sheet.clearedBalance + difference)} and what is matched comes to ` +
        `$${dollars(sheet.clearedBalance)}: a difference of $${dollars(difference)}`,
      { difference: difference / 100 },
    );
  }
  const [out] = await tx
    .insert(bankReconciliation)
    .values({
      bankAccountId: id,
      through: input.through,
      statementBalance: dollars(sheet.clearedBalance),
      bookBalance: dollars(sheet.bookBalance),
      outstanding: sheet.outstanding.map(
        (i): OutstandingItem => ({ item: i.item, on: i.on, memo: i.memo, amount: i.left / 100 }),
      ),
      note: input.note ?? null,
      closedBy: actor.principalId,
    })
    .returning();
  if (!out) throw new Error("bank_reconciliation insert returned no row");
  await tx
    .update(bankMatch)
    .set({ reconciliationId: out.id })
    .where(
      and(
        eq(bankMatch.bankAccountId, id),
        isNull(bankMatch.reconciliationId),
        lte(bankMatch.clearedOn, input.through),
      ),
    );
  await tx.update(bankAccount).set({ reconciledThrough: input.through }).where(eq(bankAccount.id, id));
  await emit(tx, actor, BANK_RECONCILIATION_KIND, "closed", out.id, {
    bankAccountId: id,
    through: input.through,
    statementBalance: Number(out.statementBalance),
  });
  return out;
}

export async function reopenReconciliation(
  tx: Tx,
  actor: SignedIn,
  reconciliationId: string,
  reason: string,
): Promise<ReconciliationRow | undefined> {
  const [found] = await tx
    .select()
    .from(bankReconciliation)
    .where(eq(bankReconciliation.id, reconciliationId));
  if (!found) return undefined;
  await locked(tx, found.bankAccountId);
  const [last, before] = await tx
    .select()
    .from(bankReconciliation)
    .where(
      and(eq(bankReconciliation.bankAccountId, found.bankAccountId), isNull(bankReconciliation.reopenedAt)),
    )
    .orderBy(desc(bankReconciliation.through))
    .limit(2);
  if (last?.id !== reconciliationId) {
    throw accountingState("Only the account's latest reconciliation is reopened");
  }
  const [row] = await tx
    .update(bankReconciliation)
    .set({ reopenedAt: new Date(), reopenedBy: actor.principalId, reopenReason: reason })
    .where(eq(bankReconciliation.id, reconciliationId))
    .returning();
  await tx
    .update(bankMatch)
    .set({ reconciliationId: null })
    .where(eq(bankMatch.reconciliationId, reconciliationId));
  await tx
    .update(bankAccount)
    .set({ reconciledThrough: before?.through ?? null })
    .where(eq(bankAccount.id, found.bankAccountId));
  await emit(tx, actor, BANK_RECONCILIATION_KIND, "reopened", reconciliationId, {
    bankAccountId: found.bankAccountId,
    through: found.through,
    reason,
  });
  return row;
}

export const listReconciliations = (db: Read, id: string) =>
  db
    .select()
    .from(bankReconciliation)
    .where(eq(bankReconciliation.bankAccountId, id))
    .orderBy(desc(bankReconciliation.through), desc(bankReconciliation.closedAt))
    .limit(500);

export async function findReconciliation(
  db: Read,
  id: string,
): Promise<{ row: ReconciliationRow; changed: Item[] } | undefined> {
  const [row] = await db.select().from(bankReconciliation).where(eq(bankReconciliation.id, id));
  if (!row) return undefined;
  const account = (await findBankAccount(db, row.bankAccountId)) as BankAccountRecord;
  // What it proved and the books say otherwise now. Matching what a change
  // left over settles it.
  const names = await db
    .select({ item: bankMatchItem.item })
    .from(bankMatchItem)
    .innerJoin(bankMatch, eq(bankMatch.id, bankMatchItem.matchId))
    .where(eq(bankMatch.reconciliationId, id));
  const items = await outstanding(db, account, EVER, [...new Set(names.map((n) => n.item))]);
  return { row, changed: items.filter((i) => i.changedBy !== 0 && i.left !== 0) };
}

// Bank accounts not proved to the end of a month, for the close's checklist.
export const notReconciled = async (db: Read, through: string) =>
  (
    await records(
      db,
      and(
        isNull(bankAccount.archivedAt),
        or(isNull(bankAccount.reconciledThrough), lt(bankAccount.reconciledThrough, through)),
      ),
    )
  ).map((r) => ({ bankAccountId: r.id, name: r.account.name, reconciledThrough: r.reconciledThrough }));
