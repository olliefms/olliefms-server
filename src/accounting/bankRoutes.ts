import { type OpenAPIHono, z } from "@hono/zod-openapi";
import type { PrincipalEnv } from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { BANK_ACCOUNT_KINDS, type BankCsvFormat } from "../db/schema/index.js";
import { IDEMPOTENT, idField, idOf, keyResponses, optionalLine } from "../fleet/http.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import {
  cursorPageSchema,
  cursorParamsSchema,
  decodeCursor,
  decodeIdCursor,
  listParamsSchema,
  page,
  pageSchema,
} from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import {
  presentBankAccount,
  presentBankLine,
  presentImport,
  presentItem,
  presentMatch,
  presentReconciliation,
  presentSuggestion,
  presentWorksheet,
} from "../policy/bank.js";
import {
  type BankAccountRecord,
  clearItems,
  createBankAccount,
  findBankAccount,
  findReconciliation,
  ignoreLine,
  importLines,
  LINE_STATUSES,
  listBankAccounts,
  listImports,
  listLines,
  listMatches,
  listReconciliations,
  matchLines,
  reconcile,
  reopenReconciliation,
  sortOut,
  suggestions,
  undoImport,
  undoMatch,
  updateBankAccount,
  worksheet,
} from "./bank.js";
import { BankCsvError, clean, MAX_LINES, readStatement, type StatementLine } from "./bankCsv.js";
import {
  badLink,
  badRequest,
  bookTools,
  day,
  instant,
  json,
  missing,
  money,
  notOpen,
  notPosted,
  READ,
  route,
  state,
  twoPlaces,
  WRITE,
} from "./http.js";

// Bank and card accounts against their statements (decisions BK1 to BK4,
// docs/operations/accounting.md).

const Undone = z.object({ reason: z.string(), at: instant, by: z.string() }).nullable();
const signed = z.number().min(-999_999_999).max(999_999_999).refine(twoPlaces, "at most two decimal places");
const nonzero = signed.refine((n) => Math.abs(n) >= 0.01, "must not be zero");

const column = z.union([singleLine(100), z.number().int().min(1).max(200)]);
const Format = z
  .object({
    columns: z
      .object({
        date: column,
        amount: column.optional().openapi({ description: "One signed amount; else moneyIn and moneyOut" }),
        moneyIn: column.optional(),
        moneyOut: column.optional(),
        description: column.optional(),
        reference: column.optional().openapi({ description: "A check or reference number" }),
        id: column.optional().openapi({ description: "The bank's own id of the transaction" }),
        direction: column
          .optional()
          .openapi({ description: "Says debit or credit beside an amount without a sign" }),
      })
      .strict()
      .refine(
        (c) => (c.amount === undefined) === (c.moneyIn !== undefined && c.moneyOut !== undefined),
        "give amount, or both moneyIn and moneyOut",
      )
      .refine(
        (c) => new Set(Object.values(c).flatMap((v) => (v === undefined ? [] : [typeof v]))).size === 1,
        "name every column by its heading, or every one by its number",
      )
      .optional()
      .openapi({ description: "Left out: the usual headings are looked for" }),
    dates: z
      .enum(["mdy", "dmy", "ymd"])
      .optional()
      .openapi({ description: "How 01/02/2026 is read (mdy); a date that starts with the year is known" }),
    flip: z
      .boolean()
      .optional()
      .openapi({ description: "true: the file shows charges above zero, as many card files do" }),
  })
  .strict()
  .openapi("BankCsvFormat");

const Account = z
  .object({
    id: z.string(),
    accountId: z.string().openapi({ description: "Its account in the ledger" }),
    number: z.string(),
    name: z.string(),
    kind: z.enum(BANK_ACCOUNT_KINDS),
    institution: z.string().nullable(),
    last4: z.string().nullable(),
    archived: z.boolean(),
    reconciledThrough: z.string().nullable(),
    csvFormat: z.union([Format, z.null()]).openapi({
      description: "How its last file was read; used when none is given",
    }),
    createdBy: z.string(),
    createdAt: instant,
    updatedAt: instant,
  })
  .openapi("BankAccount");
const accountBody = {
  kind: z.enum(BANK_ACCOUNT_KINDS),
  institution: optionalLine(100).optional(),
  last4: z
    .string()
    .regex(/^\d{4}$/, "must be four digits")
    .nullable()
    .optional()
    .openapi({ description: "The last four digits; the whole number is not kept" }),
};
const AccountCreate = z
  .object({
    accountId: idField.openapi({ description: "An asset or liability account of the ledger" }),
    ...accountBody,
  })
  .strict()
  .openapi("BankAccountCreate");
const AccountPatch = z
  .object({ ...accountBody, kind: accountBody.kind.optional(), archived: z.boolean().optional() })
  .strict()
  .openapi("BankAccountPatch");

const Import = z
  .object({
    id: z.string(),
    name: z.string().nullable(),
    added: z.number().int(),
    known: z.number().int().openapi({ description: "There already, so not added again" }),
    reconciled: z
      .number()
      .int()
      .openapi({ description: "Not added: new, but dated in days already reconciled" }),
    createdBy: z.string(),
    createdAt: instant,
  })
  .openapi("BankImport");
const ImportCreate = z
  .object({
    name: optionalLine(200).optional().openapi({ description: "The file's name" }),
    csv: z.string().min(1).max(900_000).optional().openapi({ description: "The file's text" }),
    format: Format.optional().openapi({ description: "Left out: as the account's last file was read" }),
    lines: z
      .array(
        z
          .object({
            postedOn: day,
            amount: nonzero.openapi({ description: "Money in above zero, money out below" }),
            description: singleLine(500),
            reference: optionalLine(100).optional(),
            id: optionalLine(200).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(5000)
      .optional()
      .openapi({ description: "Instead of csv" }),
  })
  .strict()
  .refine((v) => (v.lines === undefined) !== (v.csv === undefined), "give csv or lines, not both")
  .refine((v) => v.csv !== undefined || v.format === undefined, "format goes with csv")
  .openapi("BankImportCreate");
const Preview = z
  .object({
    added: z.number().int(),
    known: z.number().int(),
    reconciled: z.number().int(),
    moneyIn: money,
    moneyOut: money,
    from: z.string(),
    to: z.string(),
    lines: z
      .array(
        z.object({
          postedOn: z.string(),
          amount: money,
          description: z.string(),
          reference: z.string().nullable(),
        }),
      )
      .openapi({ description: "The first 50 as they were read" }),
  })
  .openapi("BankImportPreview");

const itemName = singleLine(300).openapi({
  description: "An item of the books, as outstanding items and suggestions name it",
});
const Match = z
  .object({
    id: z.string(),
    lineId: z.string().nullable().openapi({ description: "Null: ticked off by hand" }),
    clearedOn: z.string(),
    items: z.array(z.object({ item: z.string(), on: z.string(), memo: z.string(), amount: money })),
    entryId: z.string().nullable().openapi({ description: "The entry written for the difference" }),
    reconciliationId: z.string().nullable(),
    createdBy: z.string(),
    createdAt: instant,
  })
  .openapi("BankMatch");
const lineShape = {
  id: z.string(),
  importId: z.string(),
  postedOn: z.string(),
  amount: money.openapi({ description: "Money in above zero, money out below" }),
  description: z.string(),
  reference: z.string().nullable(),
};
const Line = z
  .object({
    ...lineShape,
    status: z.enum(LINE_STATUSES),
    match: Match.nullable(),
    ignored: Undone,
  })
  .openapi("BankLine");
const Item = z
  .object({
    item: z.string(),
    on: z.string(),
    memo: z.string(),
    source: z.object({ kind: z.string(), id: z.string() }).nullable().openapi({
      description: "The record it comes from; null for an entry written by hand",
    }),
    booked: money.openapi({ description: "What the books have" }),
    cleared: money.openapi({ description: "What of it the bank has had" }),
    left: money,
    changedBy: money.openapi({
      description: "Not zero: the record changed by this much after it was first matched",
    }),
  })
  .openapi("BankItem");
const Suggested = z
  .object({
    line: z.object(lineShape),
    items: z.array(Item),
    because: z
      .enum(["reference", "only", "nearest", "together", "history"])
      .nullable()
      .openapi({
        description:
          "reference: both show the same number. only: the one item of that amount, for the one line of it. nearest: the closest of several. " +
          "together: several items of one day come to it. history: nothing in the books; a line like it went to this " +
          "account before. null: no idea",
      }),
    difference: z.object({ accountId: z.string() }).nullable(),
  })
  .openapi("BankSuggestion");

const itemInput = z
  .object({
    item: itemName,
    amount: nonzero.optional().openapi({ description: "Left out: all that is left of it" }),
  })
  .strict();
const oncePerItem = (xs: Array<{ item: string }>) => new Set(xs.map((x) => x.item)).size === xs.length;
const Difference = z
  .object({
    accountId: idField.openapi({ description: "Where the difference goes, such as bank fees" }),
    memo: singleLine(500).optional().openapi({ description: "Left out: the bank's description" }),
    customerId: idField.optional(),
    driverId: idField.optional(),
    truckId: idField.optional(),
    trailerId: idField.optional(),
    tripId: idField.optional(),
    loadId: idField.optional(),
    factorId: idField.optional(),
    vendorId: idField.optional(),
  })
  .strict();
const MatchCreate = z
  .object({
    matches: z
      .array(
        z
          .object({
            lineId: idField,
            items: z.array(itemInput).max(500).refine(oncePerItem, "an item is there twice").default([]),
            difference: Difference.optional().openapi({
              description:
                "What the items do not cover is written to this account as an entry dated the bank's day: a fee kept " +
                "from a deposit, interest, a transfer",
            }),
          })
          .strict()
          .refine((m) => m.items.length > 0 || m.difference !== undefined, "name items or a difference"),
      )
      .min(1)
      .max(200)
      .refine((ms) => new Set(ms.map((m) => m.lineId)).size === ms.length, "a line is there twice"),
  })
  .strict()
  .openapi("BankMatchCreate");
const ClearBody = z
  .object({
    clearedOn: day.openapi({ description: "The day the bank had them, such as the statement's last" }),
    items: z.array(itemInput).min(1).max(2000).refine(oncePerItem, "an item is there twice").optional(),
    all: z.literal(true).optional().openapi({ description: "Everything outstanding on that day" }),
    except: z.array(itemName).max(2000).optional().openapi({ description: "With all: items to leave" }),
  })
  .strict()
  .refine((v) => (v.items === undefined) !== (v.all === undefined), "give items or all, not both")
  .refine((v) => v.all !== undefined || v.except === undefined, "except goes with all")
  .openapi("BankClear");
const LinePatch = z
  .object({ ignoreReason: singleLine(500).nullable().openapi({ description: "null: count the line again" }) })
  .strict()
  .openapi("BankLinePatch");
const Reason = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("BankReopen");

const Sheet = z
  .object({
    notPosted,
    through: z.string(),
    bookBalance: money.openapi({ description: "In the ledger at the end of that day" }),
    clearedBalance: money.openapi({ description: "What is matched or ticked off up to that day" }),
    openLines: z.object({ count: z.number().int(), amount: money }).openapi({
      description: "Lines of the statement up to that day neither matched nor ignored",
    }),
    difference: money.nullable().openapi({ description: "The statement's balance less clearedBalance" }),
    outstanding: z.array(Item).openapi({
      description: "In the books and not at the bank by that day. bookBalance is clearedBalance and these",
    }),
  })
  .openapi("BankWorksheet");
const reconciliationShape = {
  id: z.string(),
  bankAccountId: z.string(),
  through: z.string(),
  statementBalance: money,
  bookBalance: money,
  note: z.string().nullable(),
  closedBy: z.string(),
  closedAt: instant,
  reopened: Undone,
};
const Reconciliation = z.object(reconciliationShape).openapi("BankReconciliation");
const ReconciliationDetail = z
  .object({
    ...reconciliationShape,
    outstanding: z
      .array(z.object({ item: z.string(), on: z.string(), memo: z.string(), amount: money }))
      .openapi({ description: "In the books and not at the bank, as it was then" }),
    changed: z.array(Item).openapi({
      description:
        "Items it proved whose record changed since: what changed is outstanding now; the reconciliation stands",
    }),
  })
  .openapi("BankReconciliationDetail");
const ReconcileBody = z
  .object({
    through: day.openapi({ description: "The statement's last day" }),
    statementBalance: signed.openapi({
      description: "Its closing balance; what is owed on a card is below zero",
    }),
    note: multiLine(1000).nullable().optional(),
  })
  .strict()
  .openapi("BankReconcile");

const Id = z.object({ id: z.string() });
const listed = <T extends z.ZodTypeAny>(item: T) => json(pageSchema(item));
const badList = problemResponse("A filter is invalid (validation), or the cursor (invalid-cursor)");
const body = <T extends z.ZodTypeAny>(schema: T) => ({ content: json(schema), required: true });
const noAccount = missing("bank account");
const BASE = "/v1/accounting/bank-accounts";

const accountsRoute = route(
  {
    method: "get",
    path: BASE,
    operationId: "accounting.listBankAccounts",
    summary: "Bank and card accounts",
    request: { query: z.object({ archived: archivedFilter }) },
    responses: {
      200: { description: "Accounts", content: json(z.object({ items: z.array(Account) })) },
      400: badRequest,
    },
  },
  READ,
);
const accountRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}`,
    operationId: "accounting.getBankAccount",
    summary: "One bank or card account",
    request: { params: Id },
    responses: { 200: { description: "The account", content: json(Account) }, 404: noAccount },
  },
  READ,
);
const createAccountRoute = route(
  {
    method: "post",
    path: BASE,
    operationId: "accounting.createBankAccount",
    summary: "Make a ledger account a bank or card account",
    description: IDEMPOTENT,
    request: { body: body(AccountCreate) },
    responses: {
      201: { description: "Added", content: json(Account) },
      400: badRequest,
      409: state("the account follows records, is of another type, or is a bank account already"),
      ...badLink,
    },
  },
  WRITE,
);
const patchAccountRoute = route(
  {
    method: "patch",
    path: `${BASE}/{id}`,
    operationId: "accounting.updateBankAccount",
    summary: "Change or archive a bank account",
    description: IDEMPOTENT,
    request: { params: Id, body: body(AccountPatch) },
    responses: {
      200: { description: "Changed", content: json(Account) },
      400: badRequest,
      404: noAccount,
      409: state("its ledger account is archived"),
      ...keyResponses,
    },
  },
  WRITE,
);
const importsRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}/imports`,
    operationId: "accounting.listBankImports",
    summary: "Statement files loaded, newest first",
    request: { params: Id, query: listParamsSchema },
    responses: { 200: { description: "Files", content: listed(Import) }, 400: badList, 404: noAccount },
  },
  READ,
);
const unreadable = problemResponse(
  "A field is invalid, or the file can't be read: the message names the row (validation)",
);
const previewRoute = route(
  {
    method: "post",
    path: `${BASE}/{id}/imports/preview`,
    operationId: "accounting.previewBankImport",
    summary: "How a statement file would be read; nothing is kept",
    request: { params: Id, body: body(ImportCreate) },
    responses: {
      200: { description: "What it holds", content: json(Preview) },
      400: unreadable,
      404: noAccount,
    },
  },
  READ,
);
const importRoute = route(
  {
    method: "post",
    path: `${BASE}/{id}/imports`,
    operationId: "accounting.importBankLines",
    summary: "Load a statement file",
    description:
      `Lines loaded before are not added again, so files may overlap. At most ${MAX_LINES} lines and 900,000 ` +
      `characters. ${IDEMPOTENT}`,
    request: { params: Id, body: body(ImportCreate) },
    responses: {
      201: { description: "Loaded", content: json(Import) },
      400: unreadable,
      404: noAccount,
      409: state("the bank account is archived"),
      ...keyResponses,
    },
  },
  WRITE,
);
const undoImportRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bank-imports/{id}/undo",
    operationId: "accounting.undoBankImport",
    summary: "Take a statement file back out",
    description: `Its lines go too, those a later file held as well: load that one again. ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      200: { description: "Taken out", content: json(Import) },
      404: missing("file"),
      409: state("some of its lines are matched or reconciled"),
      ...keyResponses,
    },
  },
  WRITE,
);
const linesRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}/lines`,
    operationId: "accounting.listBankLines",
    summary: "Lines of the statements, oldest first",
    request: {
      params: Id,
      query: listParamsSchema.extend({
        status: z.enum(LINE_STATUSES).optional(),
        from: day.optional(),
        to: day.optional(),
        q: singleLine(200).optional().openapi({ description: "Text in the description or reference" }),
      }),
    },
    responses: { 200: { description: "Lines", content: listed(Line) }, 400: badList, 404: noAccount },
  },
  READ,
);
const patchLineRoute = route(
  {
    method: "patch",
    path: "/v1/accounting/bank-lines/{id}",
    operationId: "accounting.updateBankLine",
    summary: "Ignore a line, or count it again",
    description: `For one the bank sent twice; anything else is matched. ${IDEMPOTENT}`,
    request: { params: Id, body: body(LinePatch) },
    responses: {
      200: { description: "Changed", content: json(Line) },
      400: badRequest,
      404: missing("line"),
      409: state("the line is matched, or its day is reconciled"),
      ...keyResponses,
    },
  },
  WRITE,
);
const suggestionsRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}/suggestions`,
    operationId: "accounting.suggestBankMatches",
    summary: "Open lines, oldest first, each with what it most likely is",
    description:
      "Proposals only. Send the ones that are right to the matches of the account before asking for the next page: " +
      "each page is worked out by itself and may offer an item again.",
    request: { params: Id, query: cursorParamsSchema.extend({ to: day.optional() }) },
    responses: {
      200: { description: "Suggestions", content: json(cursorPageSchema(Suggested)) },
      400: badList,
      404: noAccount,
      409: notOpen,
    },
  },
  READ,
);
const matchRoute = route(
  {
    method: "post",
    path: `${BASE}/{id}/matches`,
    operationId: "accounting.matchBankLines",
    summary: "Confirm what lines of the statement are",
    description:
      "All or none of them. A line takes one item or many, all or part of each; what is left over needs an account " +
      `(difference). ${IDEMPOTENT}`,
    request: { params: Id, body: body(MatchCreate) },
    responses: {
      200: { description: "The lines, matched", content: json(z.object({ items: z.array(Line) })) },
      400: badRequest,
      404: noAccount,
      409: state(
        "a line or item is matched already, the amounts differ and no account is named, or the day is reconciled",
      ),
      ...badLink,
    },
  },
  WRITE,
);
const clearRoute = route(
  {
    method: "post",
    path: `${BASE}/{id}/clear`,
    operationId: "accounting.clearBankItems",
    summary: "Tick items off by hand, with no statement line",
    description:
      "For a paper statement, and once at the start for all that the bank had before the first file: all, except the " +
      `checks not cashed yet. ${IDEMPOTENT}`,
    request: { params: Id, body: body(ClearBody) },
    responses: {
      200: { description: "Ticked off", content: json(Match) },
      400: badRequest,
      404: noAccount,
      409: state("nothing is outstanding, an item has less left, or the day is reconciled"),
      ...badLink,
    },
  },
  WRITE,
);
const matchesRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}/matches`,
    operationId: "accounting.listBankMatches",
    summary: "What was matched and ticked off, newest first",
    request: {
      params: Id,
      query: listParamsSchema.extend({
        reconciliationId: idField.optional(),
        byHand: z.enum(["true"]).optional().openapi({ description: "true: only those with no line" }),
      }),
    },
    responses: { 200: { description: "Matches", content: listed(Match) }, 400: badList, 404: noAccount },
  },
  READ,
);
const undoMatchRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bank-matches/{id}/undo",
    operationId: "accounting.undoBankMatch",
    summary: "Take a match back",
    description: `The entry written for its difference is reversed. ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      200: { description: "Taken back", content: json(Match) },
      404: missing("match"),
      409: state("it is part of a reconciliation, or the entry written for it is matched elsewhere"),
      ...keyResponses,
    },
  },
  WRITE,
);
const sheetRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}/worksheet`,
    operationId: "accounting.bankWorksheet",
    summary: "Where the books and the bank differ at the end of a day",
    request: {
      params: Id,
      query: z.object({
        through: day.optional().openapi({ description: "Left out: today" }),
        statementBalance: z
          .string()
          .regex(/^-?\d{1,9}(\.\d{1,2})?$/, "must be an amount, such as -12.50")
          .transform(Number)
          .optional(),
      }),
    },
    responses: {
      200: { description: "The worksheet", content: json(Sheet) },
      400: badRequest,
      404: noAccount,
      409: notOpen,
    },
  },
  READ,
);
const reconciliationsRoute = route(
  {
    method: "get",
    path: `${BASE}/{id}/reconciliations`,
    operationId: "accounting.listBankReconciliations",
    summary: "Each reconciliation, latest first, reopened ones too",
    request: { params: Id },
    responses: {
      200: { description: "Reconciliations", content: json(z.object({ items: z.array(Reconciliation) })) },
      404: noAccount,
    },
  },
  READ,
);
const reconcileRoute = route(
  {
    method: "post",
    path: `${BASE}/{id}/reconciliations`,
    operationId: "accounting.reconcileBankAccount",
    summary: "Prove an account to a statement",
    description:
      "Only when every line up to that day is matched or ignored and the difference is zero. The matches are fixed " +
      `from then on. ${IDEMPOTENT}`,
    request: { params: Id, body: body(ReconcileBody) },
    responses: {
      201: { description: "Reconciled", content: json(Reconciliation) },
      400: badRequest,
      404: noAccount,
      409: state("lines are open, there is a difference, or the day is reconciled or has not come"),
      ...keyResponses,
    },
  },
  WRITE,
);
const reconciliationRoute = route(
  {
    method: "get",
    path: "/v1/accounting/bank-reconciliations/{id}",
    operationId: "accounting.getBankReconciliation",
    summary: "One reconciliation, and what changed since",
    request: { params: Id },
    responses: {
      200: { description: "The reconciliation", content: json(ReconciliationDetail) },
      404: missing("reconciliation"),
      409: notOpen,
    },
  },
  READ,
);
const reopenRoute = route(
  {
    method: "post",
    path: "/v1/accounting/bank-reconciliations/{id}/reopen",
    operationId: "accounting.reopenBankReconciliation",
    summary: "Reopen an account's latest reconciliation",
    description: `It stays on record. ${IDEMPOTENT}`,
    request: { params: Id, body: body(Reason) },
    responses: {
      200: { description: "Reopened", content: json(Reconciliation) },
      400: badRequest,
      404: missing("reconciliation"),
      409: state("it is not the latest, or is reopened already"),
      ...keyResponses,
    },
  },
  WRITE,
);

const lineCursor = z.object({ on: day, id: z.string().regex(UUID_RE) });

function statementOf(
  input: z.infer<typeof ImportCreate>,
  row: BankAccountRecord,
): { lines: StatementLine[]; format?: BankCsvFormat } {
  if (input.csv === undefined) {
    return {
      lines: (input.lines ?? []).map((l) => ({
        postedOn: l.postedOn,
        cents: Math.round(l.amount * 100),
        description: clean(l.description, 500),
        reference: l.reference ?? null,
        bankId: l.id ?? null,
      })),
    };
  }
  const format: BankCsvFormat = input.format ?? row.csvFormat ?? {};
  try {
    return { lines: readStatement(input.csv, format), format };
  } catch (err) {
    if (!(err instanceof BankCsvError)) throw err;
    throw new Problem(400, "validation", "Bad Request", err.message, {
      errors: [{ path: "csv", message: err.message }],
    });
  }
}

export function mountBankRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const { db } = deps;
  const { run, today, current, reading } = bookTools(deps);
  const before = (cursor: string | undefined) => (cursor ? decodeIdCursor(cursor).id : undefined);
  const byId = (r: { id: string }) => ({ id: r.id });
  const byDay = (r: { postedOn: string; id: string }) => ({ on: r.postedOn, id: r.id });
  const afterLine = (cursor: string | undefined) => {
    if (cursor === undefined) return undefined;
    const c = lineCursor.safeParse(decodeCursor(cursor));
    if (!c.success) {
      throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
    }
    return c.data;
  };
  const there = async (id: string): Promise<BankAccountRecord> => {
    const known = idOf(id);
    const row = known ? await findBankAccount(db, known) : undefined;
    if (!row) throw notFound("Bank account not found");
    return row;
  };
  const found = <T>(row: T | null | undefined, what = "Bank account"): T => {
    if (!row) throw notFound(`${what} not found`);
    return row;
  };
  const wanted = (id: string, what = "Bank account"): string => found(idOf(id), what);

  app.openapi(accountsRoute, async (c) =>
    c.json(
      { items: (await listBankAccounts(db, c.req.valid("query").archived)).map(presentBankAccount) },
      200,
    ),
  );
  app.openapi(accountRoute, async (c) =>
    c.json(presentBankAccount(await there(c.req.valid("param").id)), 200),
  );
  app.openapi(createAccountRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(
      await run(c, 201, async (tx, by) => presentBankAccount(await createBankAccount(tx, by, input))),
      201,
    );
  });
  app.openapi(patchAccountRoute, async (c) => {
    const id = wanted(c.req.valid("param").id);
    const input = c.req.valid("json");
    return c.json(
      await run(c, 200, async (tx, by) =>
        presentBankAccount(found(await updateBankAccount(tx, by, id, input))),
      ),
      200,
    );
  });

  app.openapi(importsRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const { limit, offset, total, cursor } = c.req.valid("query");
    const rows = await listImports(db, row.id, { limit, offset, total, before: before(cursor) });
    const { items, ...more } = page(rows, limit, byId);
    return c.json({ items: items.map(presentImport), ...more }, 200);
  });
  app.openapi(previewRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const { lines } = statementOf(c.req.valid("json"), row);
    const { counts } = await sortOut(db, row, lines);
    const on = lines.map((l) => l.postedOn).sort();
    const total = (sign: number) =>
      lines.reduce((a, l) => (Math.sign(l.cents) === sign ? a + l.cents : a), 0) / 100;
    return c.json(
      {
        ...counts,
        moneyIn: total(1),
        moneyOut: total(-1),
        from: on[0] as string,
        to: on.at(-1) as string,
        lines: lines.slice(0, 50).map((l) => ({
          postedOn: l.postedOn,
          amount: l.cents / 100,
          description: l.description,
          reference: l.reference,
        })),
      },
      200,
    );
  });
  app.openapi(importRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const input = c.req.valid("json");
    return c.json(
      await run(c, 201, async (tx, by) => {
        // Read here, so that a replay answers as it did, whatever the format is now.
        const statement = statementOf(input, found(await findBankAccount(tx, row.id)));
        return presentImport(found(await importLines(tx, by, row.id, { name: input.name, ...statement })));
      }),
      201,
    );
  });
  app.openapi(undoImportRoute, async (c) => {
    const id = wanted(c.req.valid("param").id, "File");
    return c.json(
      await run(c, 200, async (tx, by) => presentImport(found(await undoImport(tx, by, id), "File"))),
      200,
    );
  });

  app.openapi(linesRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listLines(db, row.id, { ...q, after: afterLine(cursor) });
    const { items, ...more } = page(rows, q.limit, byDay);
    return c.json({ items: items.map(presentBankLine), ...more }, 200);
  });
  app.openapi(patchLineRoute, async (c) => {
    const id = wanted(c.req.valid("param").id, "Line");
    const { ignoreReason } = c.req.valid("json");
    return c.json(
      await run(c, 200, async (tx, by) =>
        presentBankLine(found(await ignoreLine(tx, by, id, ignoreReason), "Line")),
      ),
      200,
    );
  });
  app.openapi(suggestionsRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const { cursor, limit, to } = c.req.valid("query");
    const after = afterLine(cursor);
    await current();
    const { rows } = await reading(async (tx) => ({
      rows: await suggestions(tx, row, { limit, after, to }),
    }));
    const { items, ...more } = page({ rows }, limit, (s) => byDay(s.line));
    return c.json({ items: items.map(presentSuggestion), ...more }, 200);
  });

  app.openapi(matchRoute, async (c) => {
    const id = wanted(c.req.valid("param").id);
    const { matches } = c.req.valid("json");
    // What is waiting posts first, outside the transaction that matches.
    await current();
    return c.json(
      await run(c, 200, async (tx, by) => ({
        items: found(await matchLines(tx, by, id, matches)).map(presentBankLine),
      })),
      200,
    );
  });
  app.openapi(clearRoute, async (c) => {
    const id = wanted(c.req.valid("param").id);
    const { clearedOn, items, except } = c.req.valid("json");
    await current();
    return c.json(
      await run(c, 200, async (tx, by) =>
        presentMatch(found(await clearItems(tx, by, id, { clearedOn, items, except }))),
      ),
      200,
    );
  });
  app.openapi(matchesRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const { limit, offset, total, cursor, reconciliationId, byHand } = c.req.valid("query");
    const rows = await listMatches(db, row.id, {
      limit,
      offset,
      total,
      before: before(cursor),
      reconciliationId,
      byHand: byHand === "true",
    });
    const { items, ...more } = page(rows, limit, byId);
    return c.json({ items: items.map(presentMatch), ...more }, 200);
  });
  app.openapi(undoMatchRoute, async (c) => {
    const id = wanted(c.req.valid("param").id, "Match");
    await current();
    return c.json(
      await run(c, 200, async (tx, by) => presentMatch(found(await undoMatch(tx, by, id), "Match"))),
      200,
    );
  });

  app.openapi(sheetRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    const { through, statementBalance } = c.req.valid("query");
    await current();
    const on = through ?? (await today());
    return c.json(
      await reading(async (tx) => presentWorksheet(await worksheet(tx, row, on), statementBalance)),
      200,
    );
  });
  app.openapi(reconciliationsRoute, async (c) => {
    const row = await there(c.req.valid("param").id);
    return c.json({ items: (await listReconciliations(db, row.id)).map(presentReconciliation) }, 200);
  });
  app.openapi(reconcileRoute, async (c) => {
    const id = wanted(c.req.valid("param").id);
    const input = c.req.valid("json");
    await current();
    const now = await today();
    return c.json(
      await run(c, 201, async (tx, by) =>
        presentReconciliation(found(await reconcile(tx, by, id, input, now))),
      ),
      201,
    );
  });
  app.openapi(reconciliationRoute, async (c) => {
    const id = wanted(c.req.valid("param").id, "Reconciliation");
    await current();
    const { row, changed } = found(await findReconciliation(db, id), "Reconciliation");
    return c.json(
      { ...presentReconciliation(row), outstanding: row.outstanding, changed: changed.map(presentItem) },
      200,
    );
  });
  app.openapi(reopenRoute, async (c) => {
    const id = wanted(c.req.valid("param").id, "Reconciliation");
    const { reason } = c.req.valid("json");
    await current();
    return c.json(
      await run(c, 200, async (tx, by) =>
        presentReconciliation(found(await reopenReconciliation(tx, by, id, reason), "Reconciliation")),
      ),
      200,
    );
  });
}
