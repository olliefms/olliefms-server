import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  type AccountType,
  accountingBook,
  type BookBasis,
  bankAccount,
  bill,
  billPayment,
  carrierStatement,
  customer,
  driver,
  driverReimbursement,
  escrowEntry,
  expense,
  factor,
  factorEntry,
  invoice,
  invoiceAdjustment,
  type LineBasis,
  ledgerAccount,
  ledgerDirty,
  ledgerEntry,
  ledgerExport,
  ledgerExportEntry,
  ledgerLine,
  load,
  payAdjustment,
  payment,
  postingRule,
  settlement,
  trailer,
  trip,
  truck,
  vendor,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, type Paging } from "../http/pagination.js";
import { accountingState, booksNotOpen, Problem } from "../http/problems.js";
import { cents } from "../loads/store.js";
import { isRuleKey, RULE_KEYS, type RuleKey, ruleDef, STARTER_ACCOUNTS } from "./chart.js";
import type { SourceKind } from "./movements.js";
import {
  appendEntries,
  type BookRow,
  dayAfter,
  drainWithin,
  type EntryRow,
  findBook,
  type LineRow,
  linesOf,
  loadRules,
  lockLedger,
  type NewEntry,
  reversalOf,
  standing,
} from "./post.js";

// The books, their accounts and rules, and the entries people write
// (docs/STATE_MACHINES.md section 48). Every write holds the ledger lock.

export const BOOK_KIND = "accounting_book" as const;
export const ACCOUNT_KIND = "ledger_account" as const;
export const ENTRY_KIND = "ledger_entry" as const;

export type AccountRow = typeof ledgerAccount.$inferSelect;
export type RuleRow = typeof postingRule.$inferSelect;
type Read = Pick<Tx, "select">;

// Opening waits on this until every money write under way has ended (the
// database triggers hold it shared: ledger_mark_dirty in migration 0068).
export const ACCOUNTING_OPEN_LOCK = 0x6f6c6c6765;

// Rules count from the beginning of time unless a later one replaces them.
export const FROM_THE_START = "0001-01-01";

export async function lockedBook(tx: Tx): Promise<BookRow> {
  await lockLedger(tx);
  const book = await findBook(tx);
  if (!book) throw booksNotOpen();
  return book;
}

export const firstOpenDay = (book: BookRow) =>
  book.closedThrough ? dayAfter(book.closedThrough) : dayAfter(book.startsOn, -1);

const event = (
  tx: Tx,
  actor: SignedIn,
  kind: typeof BOOK_KIND | typeof ACCOUNT_KIND | typeof ENTRY_KIND,
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${kind}.${type}`, entityKind: kind, entityId: id, actor, payload });
export const bookEvent = (
  tx: Tx,
  actor: SignedIn,
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => event(tx, actor, BOOK_KIND, type, id, payload);

// The given fields whose value is not what it was.
const changedOf = <Row extends object>(given: object, before: Row, after: Row): string[] =>
  Object.keys(given).filter((k) => before[k as keyof Row] !== after[k as keyof Row]);

// ---- the books ----

export type BookInput = {
  startsOn: string;
  fiscalYearStartMonth?: number | undefined;
  basis?: BookBasis | undefined;
  accrueRevenue?: boolean | undefined;
  accrueDriverPay?: boolean | undefined;
};

// Every money record there is, for the poster to work through.
const SOURCES: Array<[Exclude<SourceKind, "accounting_close">, (tx: Tx) => SQL]> = [
  ["invoice", () => sql`select id from ${invoice}`],
  ["payment", () => sql`select id from ${payment}`],
  ["invoice_adjustment", () => sql`select id from ${invoiceAdjustment}`],
  ["expense", () => sql`select id from ${expense}`],
  ["settlement", () => sql`select id from ${settlement} where approved_at is not null`],
  ["pay_adjustment", () => sql`select id from ${payAdjustment} where kind = 'advance'`],
  ["escrow_entry", () => sql`select id from ${escrowEntry}`],
  ["factor_entry", () => sql`select id from ${factorEntry}`],
  ["bill", () => sql`select id from ${bill}`],
  ["bill_payment", () => sql`select id from ${billPayment}`],
  ["carrier_statement", () => sql`select id from ${carrierStatement} where recorded_at is not null`],
  ["driver_reimbursement", () => sql`select id from ${driverReimbursement} where in_books`],
];

async function markEverything(tx: Tx): Promise<void> {
  for (const [kind, ids] of SOURCES) {
    await tx.execute(
      sql`insert into ${ledgerDirty} (source_kind, source_id) select ${kind}, s.id from (${ids(tx)}) s order by s.id`,
    );
  }
}

export async function openBooks(tx: Tx, actor: SignedIn, input: BookInput): Promise<BookRow> {
  await lockLedger(tx);
  if (await findBook(tx)) throw accountingState("The books are open already; change them with PATCH");
  await lockForTenant(tx, ACCOUNTING_OPEN_LOCK);
  const [book] = await tx
    .insert(accountingBook)
    .values({
      startsOn: input.startsOn,
      createdBy: actor.principalId,
      ...(input.fiscalYearStartMonth === undefined
        ? {}
        : { fiscalYearStartMonth: input.fiscalYearStartMonth }),
      ...(input.basis === undefined ? {} : { basis: input.basis }),
      ...(input.accrueRevenue === undefined ? {} : { accrueRevenue: input.accrueRevenue }),
      ...(input.accrueDriverPay === undefined ? {} : { accrueDriverPay: input.accrueDriverPay }),
    })
    .returning();
  if (!book) throw new Error("accounting_book insert returned no row");
  const controlOf = new Map(
    RULE_KEYS.filter((k) => ruleDef(k).control).map((k) => [ruleDef(k).number, k] as const),
  );
  const accounts = await tx
    .insert(ledgerAccount)
    .values(
      STARTER_ACCOUNTS.map((a) => ({
        number: a.number,
        name: a.name,
        type: a.type,
        description: a.description ?? null,
        control: controlOf.get(a.number) ?? null,
      })),
    )
    .returning({ id: ledgerAccount.id, number: ledgerAccount.number });
  const idOf = new Map(accounts.map((a) => [a.number, a.id]));
  await tx.insert(postingRule).values(
    RULE_KEYS.map((key) => ({
      key,
      effectiveFrom: FROM_THE_START,
      accountId: idOf.get(ruleDef(key).number) as string,
    })),
  );
  await markEverything(tx);
  await bookEvent(tx, actor, "opened", book.id, { startsOn: book.startsOn, basis: book.basis });
  return book;
}

export type BookPatch = { [K in keyof BookInput]?: BookInput[K] | undefined };

export async function updateBooks(tx: Tx, actor: SignedIn, input: BookPatch): Promise<BookRow> {
  const before = await lockedBook(tx);
  const moving = input.startsOn !== undefined && input.startsOn !== before.startsOn;
  if (moving) {
    if (before.closedThrough) {
      throw accountingState("The books' first day is fixed once a month is closed; reopen every month first");
    }
    const [early] = await tx
      .select({ number: ledgerEntry.number })
      .from(ledgerEntry)
      .where(
        and(
          eq(ledgerEntry.kind, "manual"),
          lt(ledgerEntry.entryOn, dayAfter(input.startsOn as string, -1)),
          standing("ledger_entry"),
        ),
      )
      .limit(1);
    if (early) {
      throw accountingState(`Entry ${early.number} was written before that day; reverse it first`);
    }
  }
  const [after] = await tx
    .update(accountingBook)
    .set({
      ...(input.startsOn === undefined ? {} : { startsOn: input.startsOn }),
      ...(input.fiscalYearStartMonth === undefined
        ? {}
        : { fiscalYearStartMonth: input.fiscalYearStartMonth }),
      ...(input.basis === undefined ? {} : { basis: input.basis }),
      ...(input.accrueRevenue === undefined ? {} : { accrueRevenue: input.accrueRevenue }),
      ...(input.accrueDriverPay === undefined ? {} : { accrueDriverPay: input.accrueDriverPay }),
      updatedAt: new Date(),
    })
    .where(eq(accountingBook.id, before.id))
    .returning();
  if (!after) throw new Error("accounting_book update returned no row");
  if (moving) await markEverything(tx);
  const changed = changedOf(input, before, after);
  if (changed.length) {
    await bookEvent(tx, actor, "updated", after.id, changePayload(BOOK_KIND, before, after, changed));
  }
  return after;
}

// ---- accounts ----

export type AccountInput = { number: string; name: string; type: AccountType; description?: string | null };
export type AccountPatch = Partial<AccountInput> & { archived?: boolean | undefined };

export const listAccounts = (db: Read, archived: "false" | "true" | "any" = "any") =>
  db
    .select()
    .from(ledgerAccount)
    .where(
      archived === "any"
        ? undefined
        : archived === "true"
          ? sql`${ledgerAccount.archivedAt} is not null`
          : isNull(ledgerAccount.archivedAt),
    )
    .orderBy(asc(ledgerAccount.number));

export async function findAccount(db: Read, id: string): Promise<AccountRow | undefined> {
  const [row] = await db.select().from(ledgerAccount).where(eq(ledgerAccount.id, id));
  return row;
}

const numberTaken = (err: unknown, number: string | undefined): never => {
  const pg = pgErrorOf(err);
  if (pg?.code === UNIQUE_VIOLATION && pg.constraint === "ledger_account_number") {
    throw accountingState(`Another account has the number ${number}`);
  }
  throw err;
};

export async function createAccount(tx: Tx, actor: SignedIn, input: AccountInput): Promise<AccountRow> {
  await lockedBook(tx);
  const [row] = await tx
    .insert(ledgerAccount)
    .values({ ...input, description: input.description ?? null })
    .returning()
    .catch((err) => numberTaken(err, input.number));
  if (!row) throw new Error("ledger_account insert returned no row");
  await event(tx, actor, ACCOUNT_KIND, "created", row.id, { number: row.number, name: row.name });
  return row;
}

export async function updateAccount(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: AccountPatch,
  today: string,
): Promise<AccountRow | undefined> {
  await lockedBook(tx);
  const before = await findAccount(tx, id);
  if (!before) return undefined;
  if (input.type !== undefined && input.type !== before.type) {
    const [used] = await tx
      .select({ one: sql`1` })
      .from(ledgerLine)
      .where(eq(ledgerLine.accountId, id))
      .limit(1);
    const [ruled] = await tx
      .select({ one: sql`1` })
      .from(postingRule)
      .where(eq(postingRule.accountId, id))
      .limit(1);
    const [bank] = await tx.select({ one: sql`1` }).from(bankAccount).where(eq(bankAccount.accountId, id));
    if (before.control || used || ruled || bank) {
      throw accountingState(
        "An account that has entries, a posting rule or a bank account keeps its type; make a new one",
      );
    }
  }
  if (input.archived && !before.archivedAt) {
    if (before.control) throw accountingState("The server posts to this account; it can't be archived");
    const [bank] = await tx
      .select({ one: sql`1` })
      .from(bankAccount)
      .where(and(eq(bankAccount.accountId, id), isNull(bankAccount.archivedAt)));
    if (bank) throw accountingState("It is a bank account here; archive that first");
    const rules = await tx.select().from(postingRule).orderBy(asc(postingRule.effectiveFrom));
    const inUse = rules.filter(
      (r) =>
        r.accountId === id &&
        // Still the rule today, or to come.
        !rules.some(
          (later) =>
            later.key === r.key && later.effectiveFrom > r.effectiveFrom && later.effectiveFrom <= today,
        ),
    );
    if (inUse.length) {
      throw accountingState("A posting rule uses this account; point the rule at another account first", {
        rules: inUse.map((r) => r.key),
      });
    }
  }
  const { archived, ...fields } = input;
  const [after] = await tx
    .update(ledgerAccount)
    .set({
      ...fields,
      ...(archived === undefined ? {} : { archivedAt: archived ? (before.archivedAt ?? new Date()) : null }),
      updatedAt: new Date(),
    })
    .where(eq(ledgerAccount.id, id))
    .returning()
    .catch((err) => numberTaken(err, input.number));
  if (!after) throw new Error("ledger_account update returned no row");
  const changed = [
    ...changedOf(fields, before, after),
    ...((before.archivedAt === null) === (after.archivedAt === null) ? [] : ["archived"]),
  ];
  if (changed.length) {
    await event(tx, actor, ACCOUNT_KIND, "updated", id, changePayload(ACCOUNT_KIND, before, after, changed));
  }
  return after;
}

// ---- rules ----

export const listRules = (db: Read) =>
  db.select().from(postingRule).orderBy(asc(postingRule.key), asc(postingRule.effectiveFrom));

export type RuleInput = { key: string; accountId: string; from?: string | undefined };

// Points a rule at another account from a day on, and posts again what the
// change moves. Closed months keep the account they had.
export async function setRule(tx: Tx, actor: SignedIn, input: RuleInput): Promise<RuleRow[]> {
  const book = await lockedBook(tx);
  const { key } = input;
  if (!isRuleKey(key)) throw linkUnavailable("key", "No such posting rule");
  const def = ruleDef(key);
  if (def.control)
    throw accountingState("The server keeps this account equal to its records; it can't be moved");
  if (key === "retained_earnings" && input.from !== undefined) {
    throw accountingState("Retained earnings has one account for every year; leave out from");
  }
  const from =
    input.from ?? (book.closedThrough && key !== "retained_earnings" ? firstOpenDay(book) : FROM_THE_START);
  if (book.closedThrough && from <= book.closedThrough && key !== "retained_earnings") {
    throw accountingState(`The books are closed through ${book.closedThrough}; choose a later day`);
  }
  const account = await findAccount(tx, input.accountId);
  if (!account || account.archivedAt)
    throw linkUnavailable("accountId", "No such account, or it is archived");
  if (account.control) throw accountingState("Only the server's own movements post to that account");
  if (!def.types.includes(account.type)) {
    throw accountingState(`This rule needs an account of type ${def.types.join(" or ")}`);
  }
  await tx
    .insert(postingRule)
    .values({ key, effectiveFrom: from, accountId: account.id })
    .onConflictDoUpdate({
      target: [postingRule.tenantId, postingRule.key, postingRule.effectiveFrom],
      set: { accountId: account.id },
    });
  await tx.execute(sql`
    insert into ${ledgerDirty} (source_kind, source_id)
    select distinct e.source_kind, e.source_id from ledger_line l join ledger_entry e on e.id = l.entry_id
    where l.rule_key = ${key} and e.belongs_on >= ${from}::date and e.kind = 'posted'
      and e.source_kind <> 'accounting_close'
      and ${standing("e")}`);
  // A record set aside may post now: try it again at once.
  await tx.update(ledgerDirty).set({ failedAt: null, error: null }).where(isNotNull(ledgerDirty.failedAt));
  await moveReleases(tx, book, key);
  await bookEvent(tx, actor, "rule_changed", book.id, { key, from, accountId: account.id });
  return listRules(tx);
}

// The last close's accrual comes back out on the day after it. That entry has
// no record behind it, so it is moved here when its rule is.
async function moveReleases(tx: Tx, book: BookRow, key: RuleKey): Promise<void> {
  const rows = await tx
    .select()
    .from(ledgerEntry)
    .where(
      and(
        eq(ledgerEntry.sourceKind, "accounting_close"),
        eq(ledgerEntry.kind, "posted"),
        gte(ledgerEntry.entryOn, firstOpenDay(book)),
        sql`exists (select 1 from ledger_line l where l.entry_id = ${ledgerEntry}.id and l.rule_key = ${key})`,
        standing("ledger_entry"),
      ),
    );
  if (!rows.length) return;
  const rules = await loadRules(tx);
  const lines = await linesOf(
    tx,
    rows.map((r) => r.id),
  );
  const out: NewEntry[] = [];
  for (const e of rows) {
    const mine = lines.get(e.id) ?? [];
    out.push(reversalOf(e, mine, e.entryOn), {
      kind: "posted",
      entryOn: e.entryOn,
      belongsOn: e.belongsOn,
      memo: e.memo,
      sourceKind: e.sourceKind,
      sourceId: e.sourceId,
      movement: e.movement,
      signature: e.signature,
      lines: mine.map(({ entryId: _e, position: _p, tenantId: _t, amount, ...l }) => ({
        ...l,
        cents: cents(amount),
        accountId: rules.accountFor(l.ruleKey as RuleKey, e.belongsOn),
      })),
    });
  }
  await appendEntries(tx, out);
}

// ---- entries ----

export type EntryRecord = EntryRow & { lines: LineRow[]; reversedById: string | null };

async function whole(db: Read, rows: EntryRow[]): Promise<EntryRecord[]> {
  const ids = rows.map((r) => r.id);
  const lines = await linesOf(db, ids);
  const reversals = ids.length
    ? await db
        .select({ id: ledgerEntry.id, of: ledgerEntry.reversesId })
        .from(ledgerEntry)
        .where(and(inArray(ledgerEntry.reversesId, ids), standing("ledger_entry")))
    : [];
  return rows.map((r) => ({
    ...r,
    lines: lines.get(r.id) ?? [],
    reversedById: reversals.find((x) => x.of === r.id)?.id ?? null,
  }));
}

export async function findEntry(db: Read, id: string): Promise<EntryRecord | undefined> {
  return (await whole(db, await db.select().from(ledgerEntry).where(eq(ledgerEntry.id, id))))[0];
}

export type EntryQuery = Paging & {
  before?: number | undefined;
  from?: string | undefined;
  to?: string | undefined;
  kind?: EntryRow["kind"] | undefined;
  sourceKind?: string | undefined;
  sourceId?: string | undefined;
  accountId?: string | undefined;
  q?: string | undefined;
  // Entries dated later than the day they are about: that month was closed.
  late?: boolean | undefined;
};

// Newest first, by number.
export async function listEntries(db: Read, q: EntryQuery): Promise<Listed<EntryRecord>> {
  const filters = and(
    q.from ? gte(ledgerEntry.entryOn, q.from) : undefined,
    q.to ? lte(ledgerEntry.entryOn, q.to) : undefined,
    q.kind ? eq(ledgerEntry.kind, q.kind) : undefined,
    q.sourceKind ? eq(ledgerEntry.sourceKind, q.sourceKind) : undefined,
    q.sourceId ? eq(ledgerEntry.sourceId, q.sourceId) : undefined,
    q.accountId
      ? sql`exists (select 1 from ledger_line l where l.entry_id = ${ledgerEntry}.id and l.account_id = ${q.accountId}::uuid)`
      : undefined,
    q.q ? ilike(ledgerEntry.memo, `%${q.q.replace(/[\\%_]/g, "\\$&")}%`) : undefined,
    q.late === undefined
      ? undefined
      : q.late
        ? sql`${ledgerEntry.entryOn} > ${ledgerEntry.belongsOn}`
        : eq(ledgerEntry.entryOn, ledgerEntry.belongsOn),
  );
  const rows = await db
    .select()
    .from(ledgerEntry)
    .where(and(filters, q.before === undefined ? undefined : lt(ledgerEntry.number, q.before)))
    .orderBy(desc(ledgerEntry.number))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await whole(db, rows), total: await countOf(db, q, ledgerEntry, filters) };
}

export const linkUnavailable = (field: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path: field, message: detail }],
  });

const DIMENSIONS = {
  customerId: customer,
  driverId: driver,
  truckId: truck,
  trailerId: trailer,
  tripId: trip,
  loadId: load,
  factorId: factor,
  vendorId: vendor,
} as const;
export type Dimension = keyof typeof DIMENSIONS;
export const DIMENSION_KEYS = Object.keys(DIMENSIONS) as Dimension[];

export type ManualLine = {
  accountId: string;
  // Debit positive, in cents.
  cents: number;
  description?: string | null | undefined;
} & { [K in Dimension]?: string | null | undefined };

export type ManualEntry = { entryOn: string; memo: string; basis: LineBasis; lines: ManualLine[] };

function assertOpen(book: BookRow, day: string) {
  if (book.closedThrough && day <= book.closedThrough) {
    throw accountingState(`The books are closed through ${book.closedThrough}`);
  }
  if (day < dayAfter(book.startsOn, -1)) {
    throw accountingState(
      `The books start on ${book.startsOn}; date an opening balance ${dayAfter(book.startsOn, -1)}`,
    );
  }
}

export async function createManualEntry(tx: Tx, actor: SignedIn, input: ManualEntry): Promise<EntryRecord> {
  const book = await lockedBook(tx);
  assertOpen(book, input.entryOn);
  const accounts = await tx
    .select()
    .from(ledgerAccount)
    .where(inArray(ledgerAccount.id, [...new Set(input.lines.map((l) => l.accountId))]));
  for (const [i, l] of input.lines.entries()) {
    const account = accounts.find((a) => a.id === l.accountId);
    if (!account || account.archivedAt) {
      throw linkUnavailable(`lines.${i}.accountId`, "No such account, or it is archived");
    }
    if (account.control) {
      throw accountingState(
        `${account.number} ${account.name} follows the records behind it; change those instead of writing to it`,
        { accountId: account.id },
      );
    }
  }
  for (const key of DIMENSION_KEYS) {
    const ids = [...new Set(input.lines.map((l) => l[key]).filter((v): v is string => !!v))];
    if (!ids.length) continue;
    const table = DIMENSIONS[key];
    const found = await tx.select({ id: table.id }).from(table).where(inArray(table.id, ids));
    if (found.length !== ids.length) throw linkUnavailable(`lines.${key}`, `No such record: ${key}`);
  }
  const [row] = await appendEntries(tx, [
    {
      kind: "manual",
      entryOn: input.entryOn,
      belongsOn: input.entryOn,
      memo: input.memo,
      createdBy: actor.principalId,
      lines: input.lines.map(({ accountId, cents: n, description, ...dims }) => ({
        accountId,
        cents: n,
        description: description ?? null,
        ruleKey: null,
        basis: input.basis,
        ...Object.fromEntries(Object.entries(dims).map(([k, v]) => [k, v ?? null])),
      })),
    },
  ]);
  if (!row) throw new Error("ledger_entry insert returned no row");
  await event(tx, actor, ENTRY_KIND, "created", row.id, { number: row.number, entryOn: row.entryOn });
  return (await findEntry(tx, row.id)) as EntryRecord;
}

export async function reverseManualEntry(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: { entryOn?: string | undefined; memo?: string | undefined },
): Promise<EntryRecord | undefined> {
  const book = await lockedBook(tx);
  const entry = await findEntry(tx, id);
  if (!entry) return undefined;
  if (entry.kind !== "manual") {
    throw accountingState(
      entry.kind === "posted"
        ? "This entry follows a record; change or void the record and the books follow"
        : "A reversal is not reversed; write a new entry",
    );
  }
  if (entry.reversedById) throw accountingState("This entry is reversed already");
  const open = book.closedThrough ? dayAfter(book.closedThrough) : entry.entryOn;
  const entryOn = input.entryOn ?? (entry.entryOn > open ? entry.entryOn : open);
  if (entryOn < entry.entryOn) throw accountingState("A reversal can't come before its entry");
  assertOpen(book, entryOn);
  const [row] = await appendEntries(tx, [
    reversalOf(entry, entry.lines, entryOn, {
      belongsOn: entryOn,
      createdBy: actor.principalId,
      ...(input.memo ? { memo: input.memo } : {}),
    }),
  ]);
  if (!row) throw new Error("ledger_entry insert returned no row");
  await event(tx, actor, ENTRY_KIND, "reversed", id, {
    number: entry.number,
    reversalId: row.id,
    entryOn: row.entryOn,
  });
  return findEntry(tx, row.id);
}

// ---- exports (AC14) ----

export type ExportRow = typeof ledgerExport.$inferSelect;

// Every entry up to the day not yet taken on this basis, as one batch.
export async function createExport(
  tx: Tx,
  actor: SignedIn,
  input: { through: string; basis?: BookBasis | undefined },
): Promise<ExportRow> {
  const book = await lockedBook(tx);
  await drainWithin(tx, book);
  const basis = input.basis ?? book.basis;
  const rows = await tx
    .select({ id: ledgerEntry.id })
    .from(ledgerEntry)
    .where(
      and(
        lte(ledgerEntry.entryOn, input.through),
        sql`exists (select 1 from ledger_line l where l.entry_id = ${ledgerEntry}.id and l.basis in ('both', ${basis}))`,
        sql`not exists (select 1 from ledger_export_entry x where x.entry_id = ${ledgerEntry}.id and x.basis = ${basis})`,
      ),
    );
  if (!rows.length) throw accountingState("Nothing new to export up to that day");
  const [last] = await tx
    .select({ n: sql<number>`coalesce(max(${ledgerExport.number}), 0)::int` })
    .from(ledgerExport);
  const [batch] = await tx
    .insert(ledgerExport)
    .values({
      number: (last?.n ?? 0) + 1,
      through: input.through,
      basis,
      entryCount: rows.length,
      createdBy: actor.principalId,
    })
    .returning();
  if (!batch) throw new Error("ledger_export insert returned no row");
  for (let i = 0; i < rows.length; i += 5000) {
    await tx
      .insert(ledgerExportEntry)
      .values(rows.slice(i, i + 5000).map((r) => ({ exportId: batch.id, entryId: r.id, basis })));
  }
  await bookEvent(tx, actor, "exported", book.id, {
    exportId: batch.id,
    number: batch.number,
    through: batch.through,
    basis,
  });
  return batch;
}

export async function listExports(db: Read, q: Paging & { before?: number | undefined }) {
  const rows = await db
    .select()
    .from(ledgerExport)
    .where(q.before === undefined ? undefined : lt(ledgerExport.number, q.before))
    .orderBy(desc(ledgerExport.number))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, ledgerExport, undefined) };
}

export async function findExport(db: Read, id: string): Promise<ExportRow | undefined> {
  const [row] = await db.select().from(ledgerExport).where(eq(ledgerExport.id, id));
  return row;
}

// One row a line, in the shape every accounting program's journal import can
// be mapped to: a number and date per entry, debit and credit columns.
export async function exportRows(db: Read, batch: ExportRow): Promise<unknown[][]> {
  const rows = await db
    .select({
      e: ledgerEntry,
      l: ledgerLine,
      accountNumber: ledgerAccount.number,
      accountName: ledgerAccount.name,
      customer: customer.name,
      driver: driver.name,
      truck: truck.unitNumber,
      trip: trip.tripNumber,
      load: load.loadNumber,
      vendor: vendor.name,
    })
    .from(ledgerExportEntry)
    .innerJoin(ledgerEntry, eq(ledgerEntry.id, ledgerExportEntry.entryId))
    .innerJoin(ledgerLine, eq(ledgerLine.entryId, ledgerEntry.id))
    .innerJoin(ledgerAccount, eq(ledgerAccount.id, ledgerLine.accountId))
    .leftJoin(customer, eq(customer.id, ledgerLine.customerId))
    .leftJoin(driver, eq(driver.id, ledgerLine.driverId))
    .leftJoin(truck, eq(truck.id, ledgerLine.truckId))
    .leftJoin(trip, eq(trip.id, ledgerLine.tripId))
    .leftJoin(load, eq(load.id, ledgerLine.loadId))
    .leftJoin(vendor, eq(vendor.id, ledgerLine.vendorId))
    .where(
      and(
        eq(ledgerExportEntry.exportId, batch.id),
        or(eq(ledgerLine.basis, "both"), eq(ledgerLine.basis, batch.basis)),
      ),
    )
    .orderBy(asc(ledgerEntry.number), asc(ledgerLine.position));
  const money = (n: number) => (n / 100).toFixed(2);
  return [
    [
      "journal_no",
      "journal_date",
      "account_number",
      "account_name",
      "debit",
      "credit",
      "description",
      "name",
      "customer",
      DRIVER_KIND,
      "truck",
      "trip",
      "load",
      "belongs_to",
      "source",
      "vendor",
    ],
    ...rows.map((r) => {
      const n = cents(r.l.amount);
      return [
        r.e.number,
        r.e.entryOn,
        r.accountNumber,
        r.accountName,
        n > 0 ? money(n) : "",
        n < 0 ? money(-n) : "",
        r.l.description ?? r.e.memo,
        r.customer ?? r.vendor ?? r.driver ?? "",
        r.customer,
        r.driver,
        r.truck,
        r.trip,
        r.load,
        r.e.belongsOn,
        r.e.sourceKind ?? "manual",
        r.vendor,
      ];
    }),
  ];
}
