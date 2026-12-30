import { and, asc, desc, eq, gt, gte, ilike, inArray, lt, lte, or, type SQL, sql } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import {
  document,
  driver,
  TOLL_HOLDS,
  type TollChange,
  type TollCsvFormat,
  type TollFlag,
  type TollReview,
  tollAccount,
  tollCharge,
  tollImport,
  tollPayment,
  tollTag,
  tollTagSpan,
  trailer,
  trip,
  truck,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { writeEvent } from "../events/journal.js";
import { fleetZone } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { countOf, type Listed, nothingListed, type Paging } from "../http/pagination.js";
import { nameTaken, Problem } from "../http/problems.js";
import { cents } from "../loads/store.js";
import { type PaymentLine, paymentMarks, type TollFile, type TollLine, tagKeyOf, tollMarks } from "./csv.js";
import { type ChargeRow, chargesOfTags, crewFor, judgeDoubles, matchCharges, unbooked } from "./match.js";

// Every write to tolls but booking them (src/tolls/book.ts): accounts, tags,
// files taken in, and what a person says of a charge. docs/STATE_MACHINES.md
// section 65. A charge moves no money: the expense it is part of does.

// One write at a time in a company, so that no toll is matched, booked and
// taken out by two at once. Taken before any row lock.
const TOLL_LOCK = 0x746f6c6c;
export const lockTolls = (tx: Tx) => lockForTenant(tx, TOLL_LOCK);

export const TOLL_ACCOUNT_KIND = "toll_account";
export const TOLL_TAG_KIND = "toll_tag";
export const TOLL_CHARGE_KIND = "toll_charge";

type Db = Pick<Tx, "select">;
export type AccountRow = typeof tollAccount.$inferSelect;
export type AccountRecord = AccountRow & {
  // In cents: what was charged, what was paid in.
  charged: number;
  paidIn: number;
};
export type SpanRow = typeof tollTagSpan.$inferSelect;
export type TagRecord = typeof tollTag.$inferSelect & { spans: SpanRow[] };
export type ImportRow = typeof tollImport.$inferSelect;
export type PaymentRow = typeof tollPayment.$inferSelect;
export type ChargeRecord = ChargeRow & { booked: boolean };

export const tollState = (detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, "toll-state", "Conflict", detail, extra);
export const badField = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path, message }],
  });
export const unavailable = (path: string, detail: string) =>
  new Problem(422, "link-unavailable", "Unprocessable Content", detail, {
    errors: [{ path, message: detail }],
  });
export const dollars = (n: number) => (n / 100).toFixed(2);
const chunks = <T>(xs: T[], n: number): T[][] =>
  Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));

export const emit = (
  tx: Tx,
  actor: SignedIn,
  kind: string,
  type: string,
  id: string,
  payload: Record<string, unknown>,
) => writeEvent(tx, { type: `${kind}.${type}`, entityKind: kind, entityId: id, actor, payload });

// ---- accounts ----

const sumOf = (table: typeof tollCharge | typeof tollPayment) =>
  sql<string>`coalesce((select sum(s.amount) from ${table} s where s.account_id = ${sql.raw('"toll_account"."id"')}), 0)`;

export async function listAccounts(db: Db, id?: string): Promise<AccountRecord[]> {
  const rows = await db
    .select({ row: tollAccount, charged: sumOf(tollCharge), paidIn: sumOf(tollPayment) })
    .from(tollAccount)
    .where(id ? eq(tollAccount.id, id) : undefined)
    .orderBy(asc(sql`lower(${tollAccount.name})`), asc(tollAccount.id));
  return rows.map((r) => ({ ...r.row, charged: cents(r.charged), paidIn: cents(r.paidIn) }));
}
export const findAccount = async (db: Db, id: string) => (await listAccounts(db, id))[0];

export type AccountInput = {
  name?: string | undefined;
  accountNumber?: string | null | undefined;
  timezone?: string | null | undefined;
  archived?: boolean | undefined;
};

const named = async <T>(write: () => Promise<T>, constraint: string, taken: () => Problem): Promise<T> => {
  try {
    return await write();
  } catch (err) {
    const e = pgErrorOf(err);
    if (e.code === UNIQUE_VIOLATION && e.constraint === constraint) throw taken();
    throw err;
  }
};
const sameName = () => nameTaken("Another toll account has this name");

export async function createAccount(tx: Tx, actor: SignedIn, input: AccountInput & { name: string }) {
  await lockTolls(tx);
  const [row] = await named(
    () =>
      tx
        .insert(tollAccount)
        .values({
          name: input.name,
          accountNumber: input.accountNumber ?? null,
          timezone: input.timezone ?? null,
          createdBy: actor.principalId,
        })
        .returning({ id: tollAccount.id }),
    "toll_account_name_unique",
    sameName,
  );
  if (!row) throw new Error("toll_account insert returned no row");
  emit(tx, actor, TOLL_ACCOUNT_KIND, "created", row.id, { name: input.name });
  return findAccount(tx, row.id);
}

export async function updateAccount(tx: Tx, actor: SignedIn, id: string, input: AccountInput) {
  await lockTolls(tx);
  const before = await findAccount(tx, id);
  if (!before) return undefined;
  const { archived, ...rest } = input;
  const set = {
    ...rest,
    ...(archived === undefined ? {} : { archivedAt: archived ? (before.archivedAt ?? new Date()) : null }),
  };
  await named(
    () =>
      tx
        .update(tollAccount)
        .set({ ...set, updatedAt: new Date() })
        .where(eq(tollAccount.id, id)),
    "toll_account_name_unique",
    sameName,
  );
  const after = (await findAccount(tx, id)) as AccountRecord;
  const changed = [
    ...(["name", "accountNumber", "timezone"] as const).filter((k) => before[k] !== after[k]),
    ...((before.archivedAt === null) === (after.archivedAt === null) ? [] : ["archived"]),
  ];
  if (changed.length) {
    emit(
      tx,
      actor,
      TOLL_ACCOUNT_KIND,
      "updated",
      id,
      changePayload(TOLL_ACCOUNT_KIND, before, after, changed),
    );
  }
  return after;
}

const openAccount = async (tx: Tx, id: string): Promise<AccountRecord | undefined> => {
  const row = await findAccount(tx, id);
  if (row?.archivedAt) throw tollState("This toll account is archived");
  return row;
};

// ---- tags ----

export type SpanInput = {
  truckId?: string | null | undefined;
  trailerId?: string | null | undefined;
  from?: Date | null | undefined;
  until?: Date | null | undefined;
};
export type TagInput = {
  number?: string | undefined;
  note?: string | null | undefined;
  spans?: SpanInput[] | undefined;
};

async function withSpans(db: Db, rows: Array<typeof tollTag.$inferSelect>): Promise<TagRecord[]> {
  if (!rows.length) return [];
  const spans = await db
    .select()
    .from(tollTagSpan)
    .where(
      inArray(
        tollTagSpan.tagId,
        rows.map((r) => r.id),
      ),
    )
    .orderBy(sql`${tollTagSpan.fromAt} asc nulls first`, asc(tollTagSpan.id));
  return rows.map((r) => ({ ...r, spans: spans.filter((s) => s.tagId === r.id) }));
}
export const findTag = async (db: Db, id: string) =>
  (await withSpans(db, await db.select().from(tollTag).where(eq(tollTag.id, id))))[0];

export async function listTags(
  db: Db,
  q: Paging & {
    after?: string | undefined;
    accountId?: string | undefined;
    truckId?: string | undefined;
    trailerId?: string | undefined;
  },
): Promise<Listed<TagRecord>> {
  const inUnit = (column: "truck_id" | "trailer_id", id: string) =>
    sql`exists (select 1 from ${tollTagSpan} s where s.tag_id = ${sql.raw('"toll_tag"."id"')}
      and s.${sql.raw(column)} = ${id} and (s.until_at is null or s.until_at > now()))`;
  const filters = and(
    q.accountId ? eq(tollTag.accountId, q.accountId) : undefined,
    q.truckId ? inUnit("truck_id", q.truckId) : undefined,
    q.trailerId ? inUnit("trailer_id", q.trailerId) : undefined,
  );
  const rows = await db
    .select()
    .from(tollTag)
    .where(and(filters, q.after ? gt(tollTag.id, q.after) : undefined))
    .orderBy(asc(tollTag.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: await withSpans(db, rows), total: await countOf(db, q, tollTag, filters) };
}

// One vehicle at a time, each of them real.
async function checkSpans(tx: Tx, spans: SpanInput[]) {
  const wanted = (k: "truckId" | "trailerId") => [
    ...new Set(spans.map((s) => s[k]).filter((v): v is string => !!v)),
  ];
  const [trucks, trailers] = [wanted("truckId"), wanted("trailerId")];
  const known = new Set(
    [
      ...(trucks.length
        ? await tx.select({ id: truck.id }).from(truck).where(inArray(truck.id, trucks))
        : []),
      ...(trailers.length
        ? await tx.select({ id: trailer.id }).from(trailer).where(inArray(trailer.id, trailers))
        : []),
    ].map((r) => r.id),
  );
  const inOrder = spans
    .map((s, i) => ({ s, i, from: s.from?.getTime() ?? -Infinity, until: s.until?.getTime() ?? Infinity }))
    .sort((a, b) => a.from - b.from);
  for (const [n, x] of inOrder.entries()) {
    const path = `vehicles.${x.i}`;
    if (!!x.s.truckId === !!x.s.trailerId) throw badField(path, "name a truck or a trailer, one of them");
    const unit = (x.s.truckId ?? x.s.trailerId) as string;
    if (!known.has(unit)) throw unavailable(path, `No ${x.s.truckId ? "truck" : "trailer"} ${unit}`);
    if (x.until <= x.from) throw badField(`${path}.until`, "must be after from");
    const before = inOrder[n - 1];
    if (before && before.until > x.from) {
      throw badField(path, "a tag is in one vehicle at a time; end the one before it first");
    }
  }
}

const writeSpans = async (tx: Tx, tagId: string, spans: SpanInput[]) => {
  await tx.delete(tollTagSpan).where(eq(tollTagSpan.tagId, tagId));
  if (spans.length) {
    await tx.insert(tollTagSpan).values(
      spans.map((s) => ({
        tagId,
        truckId: s.truckId ?? null,
        trailerId: s.trailerId ?? null,
        fromAt: s.from ?? null,
        untilAt: s.until ?? null,
      })),
    );
  }
};
const tagTaken = () => new Problem(409, "toll-tag-taken", "Conflict", "This tag is entered already");

async function rematch(tx: Tx, ids: string[]) {
  if (ids.length) await matchCharges(tx, ids, await fleetZone(tx));
}

export async function createTag(
  tx: Tx,
  actor: SignedIn,
  accountId: string,
  input: TagInput & { number: string },
): Promise<TagRecord | undefined> {
  await lockTolls(tx);
  if (!(await openAccount(tx, accountId))) return undefined;
  const tagKey = tagKeyOf(input.number);
  if (!tagKey) throw badField("number", "has no digit or letter");
  const spans = input.spans ?? [];
  await checkSpans(tx, spans);
  const [row] = await named(
    () =>
      tx
        .insert(tollTag)
        .values({
          accountId,
          number: input.number,
          tagKey,
          note: input.note ?? null,
          createdBy: actor.principalId,
        })
        .returning(),
    "toll_tag_key_unique",
    tagTaken,
  );
  if (!row) throw new Error("toll_tag insert returned no row");
  await writeSpans(tx, row.id, spans);
  emit(tx, actor, TOLL_TAG_KIND, "created", row.id, { number: input.number });
  await rematch(tx, await chargesOfTags(tx, [tagKey], spans.map(unitOf)));
  return findTag(tx, row.id);
}
const unitOf = (s: SpanInput | SpanRow) => ({ truckId: s.truckId ?? null, trailerId: s.trailerId ?? null });

export async function updateTag(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: TagInput,
): Promise<TagRecord | undefined> {
  await lockTolls(tx);
  const before = await findTag(tx, id);
  if (!before) return undefined;
  const tagKey = input.number === undefined ? before.tagKey : tagKeyOf(input.number);
  if (!tagKey) throw badField("number", "has no digit or letter");
  if (input.spans) await checkSpans(tx, input.spans);
  await named(
    () =>
      tx
        .update(tollTag)
        .set({
          tagKey,
          ...(input.number === undefined ? {} : { number: input.number }),
          ...(input.note === undefined ? {} : { note: input.note }),
          updatedAt: new Date(),
        })
        .where(eq(tollTag.id, id)),
    "toll_tag_key_unique",
    tagTaken,
  );
  if (input.spans) await writeSpans(tx, id, input.spans);
  const after = (await findTag(tx, id)) as TagRecord;
  const spansOf = (t: TagRecord) =>
    JSON.stringify(t.spans.map((s) => [s.truckId, s.trailerId, s.fromAt, s.untilAt]));
  const changed = [
    ...(["number", "note"] as const).filter((k) => before[k] !== after[k]),
    ...(spansOf(before) === spansOf(after) ? [] : ["vehicles"]),
  ];
  if (changed.length) {
    emit(tx, actor, TOLL_TAG_KIND, "updated", id, changePayload(TOLL_TAG_KIND, before, after, changed));
  }
  if (changed.some((k) => k !== "note")) {
    const units = [...before.spans, ...after.spans].map(unitOf);
    await rematch(tx, await chargesOfTags(tx, [before.tagKey, tagKey], units));
  }
  return after;
}

export async function deleteTag(tx: Tx, actor: SignedIn, id: string): Promise<TagRecord | undefined> {
  await lockTolls(tx);
  const before = await findTag(tx, id);
  if (!before) return undefined;
  await tx.delete(tollTag).where(eq(tollTag.id, id));
  emit(tx, actor, TOLL_TAG_KIND, "deleted", id, { number: before.number });
  await rematch(tx, await chargesOfTags(tx, [before.tagKey], before.spans.map(unitOf)));
  return before;
}

// ---- files ----

export type Sorted = {
  charges: Array<TollLine & { fingerprint: string }>;
  payments: Array<PaymentLine & { fingerprint: string }>;
  changes: TollChange[];
  counts: { added: number; known: number; changed: number; differs: number; payments: number };
  // Every charge of the file, in cents.
  total: number;
};

// Another amount is another charge to look at; a dispute goes on.
const unlooked = {
  review: sql`nullif(${tollCharge.review}, 'ok')`,
  reviewedBy: sql`case when ${tollCharge.review} = 'ok' then null else ${tollCharge.reviewedBy} end`,
  reviewedAt: sql`case when ${tollCharge.review} = 'ok' then null else ${tollCharge.reviewedAt} end`,
};

// What each line is known as: by its time as given, or else as the other kind of
// file gave it. Nothing there is two lines at once.
async function firstAsGiven<T>(
  marks: string[],
  turned: string[],
  find: (wanted: string[]) => Promise<Map<string, T>>,
  idOf: (known: T) => string,
): Promise<Array<T | undefined>> {
  const there = await find(marks);
  const out = marks.map((m) => there.get(m));
  const taken = new Set([...there.values()].map(idOf));
  const missing = turned.filter((m, i) => !out[i] && m !== marks[i]);
  if (!missing.length) return out;
  const others = await find(missing);
  return out.map((k, i) => {
    if (k) return k;
    const other = others.get(turned[i] as string);
    return other !== undefined && !taken.has(idOf(other)) ? other : undefined;
  });
}

// What of a file is new to the account.
export async function sortTolls(db: Db, accountId: string, file: TollFile): Promise<Sorted> {
  type Known = { id: string; cents: number; open: boolean };
  const marks = tollMarks(file.charges);
  const find = async (wanted: string[]) => {
    const there = new Map<string, Known>();
    for (const part of chunks(wanted, 5000)) {
      const rows = await db
        .select({
          id: tollCharge.id,
          f: tollCharge.fingerprint,
          amount: tollCharge.amount,
          open: sql<boolean>`${unbooked}`,
        })
        .from(tollCharge)
        .where(and(eq(tollCharge.accountId, accountId), inArray(tollCharge.fingerprint, part)));
      for (const r of rows) there.set(r.f, { id: r.id, cents: cents(r.amount), open: r.open });
    }
    return there;
  };
  const known = await firstAsGiven(marks, tollMarks(file.charges, true), find, (k) => k.id);
  const charges: Sorted["charges"] = [];
  const changes: Sorted["changes"] = [];
  let differs = 0;
  for (const [i, l] of file.charges.entries()) {
    const fingerprint = marks[i] as string;
    const old = known[i];
    if (!old) charges.push({ ...l, fingerprint });
    else if (old.cents !== l.cents) {
      if (old.open) changes.push({ id: old.id, from: old.cents, to: l.cents });
      else differs++;
    }
  }
  const paid = paymentMarks(file.payments);
  const findPaid = async (wanted: string[]) => {
    const had = new Map<string, string>();
    for (const part of chunks(wanted, 5000)) {
      const rows = await db
        .select({ f: tollPayment.fingerprint })
        .from(tollPayment)
        .where(and(eq(tollPayment.accountId, accountId), inArray(tollPayment.fingerprint, part)));
      for (const r of rows) if (r.f) had.set(r.f, r.f);
    }
    return had;
  };
  const had = await firstAsGiven(paid, paymentMarks(file.payments, true), findPaid, (f) => f);
  const payments = file.payments
    .map((p, i) => ({ ...p, fingerprint: paid[i] as string }))
    .filter((_, i) => !had[i]);
  return {
    charges,
    payments,
    changes,
    counts: {
      added: charges.length,
      known: file.charges.length - charges.length,
      changed: changes.length,
      differs,
      payments: payments.length,
    },
    total: file.charges.reduce((n, l) => n + l.cents, 0),
  };
}

export type ImportInput = {
  name?: string | null | undefined;
  statementNumber?: string | null | undefined;
  statementOn?: string | null | undefined;
  dueOn?: string | null | undefined;
  amountDue?: number | null | undefined;
  documentId?: string | null | undefined;
  format?: TollCsvFormat | undefined;
};

export async function importTolls(
  tx: Tx,
  actor: SignedIn,
  accountId: string,
  file: TollFile,
  input: ImportInput,
  mayAttach: (tx: Tx, documentId: string) => Promise<boolean>,
): Promise<ImportRow | undefined> {
  await lockTolls(tx);
  if (!(await openAccount(tx, accountId))) return undefined;
  if (input.documentId) {
    const [doc] = await tx
      .select({ archivedAt: document.archivedAt })
      .from(document)
      .where(eq(document.id, input.documentId));
    if (!doc || doc.archivedAt || !(await mayAttach(tx, input.documentId))) {
      throw unavailable("documentId", `No document ${input.documentId}`);
    }
  }
  const sorted = await sortTolls(tx, accountId, file);
  const [batch] = await tx
    .insert(tollImport)
    .values({
      accountId,
      name: input.name ?? null,
      statementNumber: input.statementNumber ?? null,
      statementOn: input.statementOn ?? null,
      dueOn: input.dueOn ?? null,
      amountDue:
        input.amountDue === undefined || input.amountDue === null ? null : input.amountDue.toFixed(2),
      documentId: input.documentId ?? null,
      total: dollars(sorted.total),
      ...sorted.counts,
      changes: sorted.changes,
      createdBy: actor.principalId,
    })
    .returning();
  if (!batch) throw new Error("toll_import insert returned no row");
  const ids = sorted.changes.map((c) => c.id);
  for (const part of chunks(sorted.charges, 1000)) {
    const rows = await tx
      .insert(tollCharge)
      .values(
        part.map(({ cents: c, moment: _, ...l }) => ({
          ...l,
          accountId,
          importId: batch.id,
          amount: dollars(c),
          tagKey: l.tagNumber ? tagKeyOf(l.tagNumber) || null : null,
        })),
      )
      .returning({ id: tollCharge.id });
    ids.push(...rows.map((r) => r.id));
  }
  for (const c of sorted.changes) {
    await tx
      .update(tollCharge)
      .set({ amount: dollars(c.to), ...unlooked })
      .where(eq(tollCharge.id, c.id));
  }
  if (sorted.payments.length) {
    await tx.insert(tollPayment).values(
      sorted.payments.map(({ cents: c, moment: _, ...p }) => ({
        ...p,
        accountId,
        importId: batch.id,
        amount: dollars(c),
        createdBy: actor.principalId,
      })),
    );
  }
  if (input.format) {
    // The sign of its tolls too, so that a file of credits alone is read right.
    const format = { ...input.format, ...(file.negative === undefined ? {} : { negative: file.negative }) };
    await tx.update(tollAccount).set({ csvFormat: format }).where(eq(tollAccount.id, accountId));
  }
  emit(tx, actor, TOLL_ACCOUNT_KIND, "imported", accountId, { importId: batch.id, ...sorted.counts });
  await rematch(tx, ids);
  return batch;
}

export async function listImports(
  db: Db,
  q: Paging & { accountId?: string | undefined; before?: string | undefined },
): Promise<Listed<ImportRow>> {
  const filters = q.accountId ? eq(tollImport.accountId, q.accountId) : undefined;
  const rows = await db
    .select()
    .from(tollImport)
    .where(and(filters, q.before ? lt(tollImport.id, q.before) : undefined))
    .orderBy(desc(tollImport.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, tollImport, filters) };
}

// Takes a file back out: the wrong account's, or read with the wrong columns.
export async function undoImport(tx: Tx, actor: SignedIn, id: string): Promise<ImportRow | undefined> {
  await lockTolls(tx);
  const [row] = await tx.select().from(tollImport).where(eq(tollImport.id, id));
  if (!row) return undefined;
  const [held] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(tollCharge)
    .where(and(eq(tollCharge.importId, id), sql`not ${unbooked}`));
  if (held?.n) {
    throw tollState(`${held.n} of its tolls are part of an expense; delete or void those expenses first`);
  }
  // Amounts it changed go back. One a later file changed again stays, and that
  // file's own undoing then goes back past this one.
  const back = new Map(row.changes.map((c) => [c.id, c]));
  if (back.size) {
    const later = await tx
      .select({ id: tollImport.id, changes: tollImport.changes })
      .from(tollImport)
      .where(
        and(
          eq(tollImport.accountId, row.accountId),
          gt(tollImport.id, id),
          sql`jsonb_array_length(${tollImport.changes}) > 0`,
        ),
      )
      .orderBy(asc(tollImport.id));
    for (const l of later) {
      let touched = false;
      const changes = l.changes.map((c) => {
        const mine = back.get(c.id);
        if (!mine) return c;
        back.delete(c.id);
        touched = true;
        return { ...c, from: mine.from };
      });
      if (touched) await tx.update(tollImport).set({ changes }).where(eq(tollImport.id, l.id));
    }
  }
  if (back.size) {
    const [counted] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(tollCharge)
      .where(and(inArray(tollCharge.id, [...back.keys()]), sql`not ${unbooked}`));
    if (counted?.n) {
      throw tollState(
        "It changed the amount of tolls that are part of an expense since; delete or void those expenses first",
      );
    }
  }
  const gone = await tx
    .delete(tollCharge)
    .where(eq(tollCharge.importId, id))
    .returning({ on: tollCharge.occurredOn });
  for (const c of back.values()) {
    await tx
      .update(tollCharge)
      .set({ amount: dollars(c.from), ...unlooked })
      .where(eq(tollCharge.id, c.id));
  }
  await tx.delete(tollPayment).where(eq(tollPayment.importId, id));
  await tx.delete(tollImport).where(eq(tollImport.id, id));
  emit(tx, actor, TOLL_ACCOUNT_KIND, "import_undone", row.accountId, {
    importId: id,
    removed: gone.length,
    restored: back.size,
  });
  // Those called a duplicate of one that goes are judged again.
  await judgeDoubles(
    tx,
    gone.map((g) => g.on),
  );
  await rematch(tx, [...back.keys()]);
  return row;
}

// ---- payments into a prepaid account ----

export async function addPayment(
  tx: Tx,
  actor: SignedIn,
  accountId: string,
  input: {
    paidOn: string;
    amount: number;
    reference?: string | null | undefined;
    note?: string | null | undefined;
  },
): Promise<PaymentRow | undefined> {
  await lockTolls(tx);
  if (!(await openAccount(tx, accountId))) return undefined;
  const line = {
    cents: cents(input.amount),
    paidOn: input.paidOn,
    reference: input.reference ?? null,
    note: input.note ?? null,
  };
  // Marked like a file's, so a statement that lists it later doesn't add it again.
  const [fingerprint] = paymentMarks([line]);
  const enteredAlready = () =>
    tollState("This payment is entered already; give each its reference if there were two");
  // One from a file with exact times is marked by those, not by this day.
  const [same] = await tx
    .select({ id: tollPayment.id })
    .from(tollPayment)
    .where(
      and(
        eq(tollPayment.accountId, accountId),
        eq(tollPayment.paidOn, line.paidOn),
        eq(tollPayment.amount, dollars(line.cents)),
        sql`${tollPayment.reference} is not distinct from ${line.reference}`,
      ),
    )
    .limit(1);
  if (same) throw enteredAlready();
  const [row] = await named(
    () =>
      tx
        .insert(tollPayment)
        .values({
          accountId,
          paidOn: line.paidOn,
          amount: dollars(line.cents),
          reference: line.reference,
          note: line.note,
          fingerprint,
          createdBy: actor.principalId,
        })
        .returning(),
    "toll_payment_once",
    enteredAlready,
  );
  if (!row) throw new Error("toll_payment insert returned no row");
  emit(tx, actor, TOLL_ACCOUNT_KIND, "paid_in", accountId, { paymentId: row.id, amount: Number(row.amount) });
  return row;
}

export async function removePayment(tx: Tx, actor: SignedIn, id: string): Promise<PaymentRow | undefined> {
  await lockTolls(tx);
  const [row] = await tx.delete(tollPayment).where(eq(tollPayment.id, id)).returning();
  if (!row) return undefined;
  emit(tx, actor, TOLL_ACCOUNT_KIND, "payment_removed", row.accountId, {
    paymentId: id,
    amount: Number(row.amount),
  });
  return row;
}

export async function listPayments(
  db: Db,
  accountId: string,
  q: Paging & { before?: string | undefined },
): Promise<Listed<PaymentRow>> {
  const filters = eq(tollPayment.accountId, accountId);
  const rows = await db
    .select()
    .from(tollPayment)
    .where(and(filters, q.before ? lt(tollPayment.id, q.before) : undefined))
    .orderBy(desc(tollPayment.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows, total: await countOf(db, q, tollPayment, filters) };
}

// ---- charges ----

export type ChargeQuery = {
  // Only this driver's (a :self reader), or none.
  ownDriverId?: string | "none" | undefined;
  accountId?: string | undefined;
  importId?: string | undefined;
  expenseId?: string | undefined;
  truckId?: string | undefined;
  trailerId?: string | undefined;
  driverId?: string | undefined;
  tripId?: string | undefined;
  // open: no expense counts it; unmatched and to_check: what it waits for (below);
  // disputed, in an expense or not.
  status?: "open" | "booked" | "unmatched" | "to_check" | "disputed" | undefined;
  flag?: TollFlag | undefined;
  from?: string | undefined;
  to?: string | undefined;
  q?: string | undefined;
};

// A charge is a driver's own by its expense, whose driver it is charged to, and
// before it has one by who was driving.
const ownedBy = (driverId: string) =>
  sql`coalesce((select x.driver_id from expense x where x.id = ${tollCharge}.expense_id and x.voided_at is null),
    ${tollCharge}.driver_id) = ${driverId}`;

const ofFlags = (flags: readonly TollFlag[]) =>
  sql`array[${sql.raw(flags.map((f) => `'${f}'`).join(", "))}]::text[]`;
export const toCheck = sql`(${tollCharge.review} is null and ${tollCharge.flags} && ${ofFlags(TOLL_HOLDS)})`;
export const disputed = sql`(${tollCharge.review} is not distinct from 'disputed')`;
// No vehicle known, though the account's own fee names none and needs none.
export const unmatched = sql`(${tollCharge.truckId} is null and ${tollCharge.trailerId} is null
  and not (${tollCharge.kind} = 'fee' and ${tollCharge.tagKey} is null and ${tollCharge.plate} is null
    and ${tollCharge.unitNumber} is null))`;
// What an open toll waits for, one thing at a time, so that the lists and the
// counts agree: disputed first, then its vehicle, then a look.
export const waitsUnmatched = sql`(not ${disputed} and ${unmatched})`;
export const waitsToCheck = sql`(not ${disputed} and not ${unmatched} and ${toCheck})`;

export function chargeFilters(q: ChargeQuery): SQL | undefined {
  const like = q.q ? `%${q.q.replace(/[\\%_]/g, "\\$&")}%` : undefined;
  return and(
    q.ownDriverId ? ownedBy(q.ownDriverId) : undefined,
    q.accountId ? eq(tollCharge.accountId, q.accountId) : undefined,
    q.importId ? eq(tollCharge.importId, q.importId) : undefined,
    q.expenseId ? eq(tollCharge.expenseId, q.expenseId) : undefined,
    q.truckId ? eq(tollCharge.truckId, q.truckId) : undefined,
    q.trailerId ? eq(tollCharge.trailerId, q.trailerId) : undefined,
    q.driverId ? eq(tollCharge.driverId, q.driverId) : undefined,
    q.tripId ? eq(tollCharge.tripId, q.tripId) : undefined,
    q.status === "open" ? unbooked : undefined,
    q.status === "booked" ? sql`not ${unbooked}` : undefined,
    q.status === "unmatched" ? and(unbooked, waitsUnmatched) : undefined,
    q.status === "to_check" ? and(unbooked, waitsToCheck) : undefined,
    q.status === "disputed" ? disputed : undefined,
    q.flag ? sql`${tollCharge.flags} @> ${ofFlags([q.flag])}` : undefined,
    q.from ? gte(tollCharge.occurredOn, q.from) : undefined,
    q.to ? lte(tollCharge.occurredOn, q.to) : undefined,
    like
      ? or(
          ...[
            tollCharge.agency,
            tollCharge.entryPlaza,
            tollCharge.exitPlaza,
            tollCharge.tagNumber,
            tollCharge.plate,
            tollCharge.unitNumber,
            tollCharge.reference,
          ].map((c) => ilike(c, like)),
        )
      : undefined,
  );
}

const recordOf = { row: tollCharge, open: sql<boolean>`${unbooked}` };
const whole = (r: { row: ChargeRow; open: boolean }): ChargeRecord => ({ ...r.row, booked: !r.open });

// Newest day first.
export async function listCharges(
  db: Db,
  q: Paging & ChargeQuery & { after?: { on: string; id: string } | undefined },
): Promise<Listed<ChargeRecord>> {
  if (q.ownDriverId === "none") return nothingListed(q);
  const filters = chargeFilters(q);
  const rows = await db
    .select(recordOf)
    .from(tollCharge)
    .where(
      and(
        filters,
        q.after
          ? sql`(${tollCharge.occurredOn}, ${tollCharge.id}) < (${q.after.on}::date, ${q.after.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(tollCharge.occurredOn), desc(tollCharge.id))
    .limit(q.limit + 1)
    .offset(q.offset ?? 0);
  return { rows: rows.map(whole), total: await countOf(db, q, tollCharge, filters) };
}

export async function findCharge(db: Db, id: string): Promise<ChargeRecord | undefined> {
  const [row] = await db.select(recordOf).from(tollCharge).where(eq(tollCharge.id, id));
  return row && whole(row);
}

export type ChargePatch = {
  truckId?: string | null | undefined;
  trailerId?: string | null | undefined;
  driverId?: string | null | undefined;
  tripId?: string | null | undefined;
  // true: forget what a person said and work it out again.
  rematch?: boolean | undefined;
  review?: TollReview | null | undefined;
  reviewNote?: string | null | undefined;
};

export async function updateCharge(
  tx: Tx,
  actor: SignedIn,
  id: string,
  input: ChargePatch,
): Promise<ChargeRecord | undefined> {
  await lockTolls(tx);
  const before = await findCharge(tx, id);
  if (!before) return undefined;
  const whose = (["truckId", "trailerId", "driverId", "tripId"] as const).filter(
    (k) => input[k] !== undefined,
  );
  if ((whose.length || input.rematch) && before.booked) {
    throw tollState("An expense counts this toll; delete or void the expense first");
  }
  if (input.review === "disputed" && before.booked && !before.attached) {
    throw tollState("An expense counts this toll; delete or void the expense first, then book the rest");
  }
  const zone = await fleetZone(tx);
  const set: Partial<typeof tollCharge.$inferInsert> = {};
  if (whose.length) {
    for (const [k, table] of [
      ["truckId", truck],
      ["trailerId", trailer],
      ["driverId", driver],
      ["tripId", trip],
    ] as const) {
      const wanted = input[k];
      if (!wanted) continue;
      const [found] = await tx.select({ id: table.id }).from(table).where(eq(table.id, wanted));
      if (!found) throw unavailable(k, `No ${k.slice(0, -2)} ${wanted}`);
    }
    const unit = {
      truckId: input.truckId === undefined ? before.truckId : input.truckId,
      trailerId: input.trailerId === undefined ? before.trailerId : input.trailerId,
    };
    // Another vehicle brings its own driver and trip, unless they are given too.
    const moved = unit.truckId !== before.truckId || unit.trailerId !== before.trailerId;
    const crew = moved
      ? await crewFor(tx, unit, before, zone)
      : { ...unit, driverId: before.driverId, tripId: before.tripId };
    Object.assign(set, {
      truckId: input.truckId === undefined ? crew.truckId : input.truckId,
      trailerId: unit.trailerId,
      driverId: input.driverId === undefined ? crew.driverId : input.driverId,
      tripId: input.tripId === undefined ? crew.tripId : input.tripId,
      matchedBy: "person",
    });
    // A vehicle named settles which it was; another truck was elsewhere itself.
    const named = input.truckId !== undefined || input.trailerId !== undefined;
    const gone: TollFlag[] = [
      ...(named ? (["wrong_vehicle"] as const) : []),
      ...(set.truckId !== before.truckId ? (["truck_elsewhere", "truck_parked"] as const) : []),
    ];
    if (gone.length) set.flags = before.flags.filter((f) => !gone.includes(f));
    if (set.truckId !== before.truckId) set.confirmed = false;
  } else if (input.rematch) set.matchedBy = null;
  // Someone else's now: what was found right of it before says nothing.
  if (whose.length && before.review === "ok") Object.assign(set, unlooked);
  if (Object.keys(set).length) await tx.update(tollCharge).set(set).where(eq(tollCharge.id, id));
  if (whose.length || input.rematch) await matchCharges(tx, [id], zone);
  // Last, so that it is said of the charge as it now stands.
  const said: Partial<typeof tollCharge.$inferInsert> = {
    ...(input.review === undefined
      ? {}
      : input.review === null
        ? { review: null, reviewedBy: null, reviewedAt: null }
        : { review: input.review, reviewedBy: actor.principalId, reviewedAt: new Date() }),
    ...(input.reviewNote === undefined ? {} : { reviewNote: input.reviewNote }),
  };
  if (Object.keys(said).length) await tx.update(tollCharge).set(said).where(eq(tollCharge.id, id));
  const after = (await findCharge(tx, id)) as ChargeRecord;
  const changed = [
    ...(["truckId", "trailerId", "driverId", "tripId", "matchedBy", "review", "reviewNote"] as const).filter(
      (k) => before[k] !== after[k],
    ),
    ...(before.flags.join() === after.flags.join() ? [] : ["flags"]),
  ];
  if (changed.length) {
    emit(tx, actor, TOLL_CHARGE_KIND, "updated", id, changePayload(TOLL_CHARGE_KIND, before, after, changed));
  }
  return after;
}

// One request holds up the others' writes to tolls while it runs.
export const MAX_MATCHED = 20_000;

// Works out again whose the open charges are: a plate, the roster or a trip was
// put right since, or the truck's positions came in late.
export async function matchAgain(
  tx: Tx,
  q: { accountId?: string | undefined; from?: string | undefined; to?: string | undefined },
): Promise<{ looked: number; unmatched: number; toCheck: number }> {
  await lockTolls(tx);
  const filters = and(chargeFilters({ ...q, status: "open" }));
  const ids = (
    await tx
      .select({ id: tollCharge.id })
      .from(tollCharge)
      .where(filters)
      .limit(MAX_MATCHED + 1)
  ).map((r) => r.id);
  if (ids.length > MAX_MATCHED) {
    throw tollState(`More than ${MAX_MATCHED} tolls are open; give an account, or from and to`);
  }
  await rematch(tx, ids);
  const [left] = await tx
    .select({
      unmatched: sql<number>`(count(*) filter (where ${waitsUnmatched}))::int`,
      toCheck: sql<number>`(count(*) filter (where ${waitsToCheck}))::int`,
    })
    .from(tollCharge)
    .where(filters);
  return { looked: ids.length, unmatched: left?.unmatched ?? 0, toCheck: left?.toCheck ?? 0 };
}

// ---- totals ----

export const TOLL_GROUPS = [
  "plaza",
  "agency",
  "truck",
  "trailer",
  DRIVER_KIND,
  "trip",
  "tag",
  "account",
  "month",
] as const;
export type TollGroup = (typeof TOLL_GROUPS)[number];
export const MAX_GROUPS = 500;

const KEYS: Record<TollGroup, SQL> = {
  plaza: sql`null::text`,
  agency: sql`${tollCharge.agency}`,
  truck: sql`${tollCharge.truckId}::text`,
  trailer: sql`${tollCharge.trailerId}::text`,
  driver: sql`${tollCharge.driverId}::text`,
  trip: sql`${tollCharge.tripId}::text`,
  tag: sql`${tollCharge.tagNumber}`,
  account: sql`${tollCharge.accountId}::text`,
  month: sql`to_char(${tollCharge.occurredOn}, 'YYYY-MM')`,
};

export type TollTotal = {
  key: string | null;
  agency: string | null;
  entryPlaza: string | null;
  exitPlaza: string | null;
  // Tolls, not counting fees and money back.
  crossings: number;
  tolls: number;
  fees: number;
  // Of tolls: what was disputed.
  disputed: number;
};

// What was charged over some days, the dearest first, months in order. Disputed
// charges count, and are named apart.
export async function tollTotals(
  db: Pick<Tx, "execute">,
  q: ChargeQuery & { groupBy: TollGroup },
): Promise<{
  groups: TollTotal[];
  more: boolean;
  sum: Omit<TollTotal, "key" | "agency" | "entryPlaza" | "exitPlaza">;
}> {
  const where = chargeFilters(q) ?? sql`true`;
  const plaza = q.groupBy === "plaza";
  const place = (c: SQL) => (plaza ? c : sql`null::text`);
  const figures = sql`
    (count(*) filter (where kind = 'toll' and amount > 0))::int as crossings,
    coalesce(sum(amount) filter (where kind = 'toll'), 0)::text as tolls,
    coalesce(sum(amount) filter (where kind = 'fee'), 0)::text as fees,
    coalesce(sum(amount) filter (where review = 'disputed'), 0)::text as disputed`;
  type Row = {
    key: string | null;
    agency: string | null;
    entry: string | null;
    exit: string | null;
    crossings: number;
    tolls: string;
    fees: string;
    disputed: string;
  };
  const { rows } = await db.execute<Row>(sql`
    select ${KEYS[q.groupBy]} as key, ${place(sql`${tollCharge.agency}`)} as agency,
      ${place(sql`${tollCharge.entryPlaza}`)} as entry, ${place(sql`${tollCharge.exitPlaza}`)} as exit, ${figures}
    from ${tollCharge} where ${where} group by 1, 2, 3, 4
    order by ${q.groupBy === "month" ? sql`1` : sql`sum(amount) desc, 1, 2, 3, 4`}
    limit ${MAX_GROUPS + 1}`);
  const { rows: all } = await db.execute<Row>(sql`select ${figures} from ${tollCharge} where ${where}`);
  const of = (r: Row) => ({
    crossings: r.crossings,
    tolls: cents(r.tolls),
    fees: cents(r.fees),
    disputed: cents(r.disputed),
  });
  return {
    groups: rows
      .slice(0, MAX_GROUPS)
      .map((r) => ({ key: r.key, agency: r.agency, entryPlaza: r.entry, exitPlaza: r.exit, ...of(r) })),
    more: rows.length > MAX_GROUPS,
    sum: of(all[0] as Row),
  };
}
