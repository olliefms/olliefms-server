import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { ACCOUNT_TYPES, BOOK_BASES, ENTRY_KINDS, LINE_BASES } from "../db/schema/index.js";
import { fleetToday } from "../fleet/common.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { archivedFilter, multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeCursor, encodeCursor, listParamsSchema, page } from "../http/pagination.js";
import { booksNotOpen, notFound, Problem } from "../http/problems.js";
import { csv } from "../ifta/output.js";
import {
  presentAccount,
  presentBook,
  presentClose,
  presentEntry,
  presentExport,
  presentRule,
} from "../policy/accounting.js";
import { classifyRoute } from "../policy/credentials.js";
import { RULE_KEYS } from "./chart.js";
import { checklist, closeThrough, listCloses, nextClose, reopen } from "./close.js";
import { SOURCE_KINDS } from "./movements.js";
import { type BookRow, dayAfter, drain, failures, findBook, pendingCounts } from "./post.js";
import {
  accountLedger,
  balanceSheet,
  checks,
  fiscalYearStart,
  type LedgerCursor,
  PL_GROUPS,
  profitAndLoss,
  trialBalance,
} from "./reports.js";
import {
  createAccount,
  createExport,
  createManualEntry,
  exportRows,
  FROM_THE_START,
  findAccount,
  findEntry,
  findExport,
  listAccounts,
  listEntries,
  listExports,
  listRules,
  openBooks,
  reverseManualEntry,
  setRule,
  updateAccount,
  updateBooks,
} from "./store.js";

// The books over HTTP (decisions AC1 to AC16, docs/operations/accounting.md).
// A read posts what is waiting first, so an answer always includes the change
// made just before it.

const day = z.iso.date().refine((v) => v >= "2000-01-01" && v <= "2199-12-31", "must be from 2000 to 2199");
const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
const amount = z.number().positive().max(999_999_999).refine(twoPlaces, "at most two decimal places");
const money = z.number();
const instant = z.string().datetime();
const accountNumber = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/, "letters, digits, dots and dashes, at most 20")
  .openapi({ example: "5200" });

const Books = z
  .object({
    startsOn: z.string().openapi({ description: "The first day the books cover" }),
    fiscalYearStartMonth: z.number().int(),
    basis: z.enum(BOOK_BASES).openapi({ description: "What reports use when not asked for one" }),
    accrueRevenue: z.boolean(),
    accrueDriverPay: z.boolean(),
    closedThrough: z.string().nullable(),
    createdBy: z.string(),
    createdAt: instant,
    updatedAt: instant,
    posting: z
      .object({
        waiting: z.number().int().openapi({ description: "Changed records not posted yet" }),
        failed: z.number().int(),
        failures: z.array(
          z.object({
            source: z.object({ kind: z.string(), id: z.string() }),
            error: z.string(),
            at: instant,
          }),
        ),
      })
      .openapi({ description: "Failed ones are tried again every hour, and whenever their record changes" }),
  })
  .openapi("AccountingBooks");

const Account = z
  .object({
    id: z.string(),
    number: z.string(),
    name: z.string(),
    type: z.enum(ACCOUNT_TYPES),
    description: z.string().nullable(),
    archived: z.boolean(),
    controlledBy: z.string().nullable().openapi({
      description: "The records this account follows; only the server posts to it. Null: an ordinary account",
    }),
    createdAt: instant,
    updatedAt: instant,
  })
  .openapi("LedgerAccount");

const Rule = z
  .object({
    key: z.string(),
    label: z.string(),
    fixed: z.boolean().openapi({ description: "Can't be pointed at another account" }),
    from: z.string().nullable().openapi({ description: "Null: from the beginning" }),
    accountId: z.string(),
  })
  .openapi("PostingRule");

const dims = {
  customerId: z.string().nullable(),
  driverId: z.string().nullable(),
  truckId: z.string().nullable(),
  trailerId: z.string().nullable(),
  tripId: z.string().nullable(),
  loadId: z.string().nullable(),
  factorId: z.string().nullable(),
};
const Source = z.object({ kind: z.string(), id: z.string() }).nullable();

const Entry = z
  .object({
    id: z.string(),
    number: z.number().int(),
    kind: z.enum(ENTRY_KINDS).openapi({
      description: "posted: from a record. manual: written by a person. reversal: undoes reversesId",
    }),
    entryOn: z.string().openapi({ description: "The day it counts in the books" }),
    belongsOn: z.string().openapi({ description: "The day it is about; earlier when that month was closed" }),
    memo: z.string(),
    source: Source.openapi({ description: "The record it was posted from; null when written by hand" }),
    reversesId: z.string().nullable(),
    reversedById: z.string().nullable(),
    lines: z.array(
      z.object({
        accountId: z.string(),
        debit: money,
        credit: money,
        basis: z.enum(LINE_BASES).openapi({ description: "The basis it counts on, or both" }),
        rule: z.string().nullable(),
        description: z.string().nullable(),
        ...dims,
      }),
    ),
    createdBy: z.string().nullable().openapi({ description: "Null: posted by the server" }),
    createdAt: instant,
  })
  .openapi("LedgerEntry");

const Close = z
  .object({
    id: z.string(),
    through: z.string(),
    note: z.string().nullable(),
    closedBy: z.string(),
    closedAt: instant,
    reopened: z.object({ reason: z.string(), at: instant, by: z.string() }).nullable(),
  })
  .openapi("AccountingClose");

const CheckRow = z
  .object({
    rule: z.string(),
    accountId: z.string(),
    number: z.string(),
    name: z.string(),
    records: money.openapi({ description: "What the records themselves add up to on that day" }),
    ledger: money,
    difference: money.openapi({ description: "0 when they agree" }),
    postedLater: money.openapi({
      description: "The part of ledger dated after asOf, because the month was closed when it changed",
    }),
  })
  .openapi("AccountingCheck");

const notPosted = z
  .number()
  .int()
  .openapi({
    description:
      "Changed records this answer leaves out: waiting after a large import, or not possible to post. " +
      "GET /v1/accounting/books says which",
  });
const Checklist = z
  .object({
    notPosted,
    through: z.string(),
    blockers: z
      .array(z.string())
      .openapi({ description: "What stops the close; empty when it can go ahead" }),
    posting: z.object({ waiting: z.number().int(), failed: z.number().int() }),
    expensesToReview: z.number().int(),
    draftStatements: z.number().int(),
    unbilled: z
      .object({ loads: z.number().int(), amount: money })
      .openapi({ description: "Delivered and on no invoice by then: accrued by the close" }),
    unsettled: z
      .object({
        trips: z.number().int(),
        amount: money,
        unknown: z
          .array(z.object({ tripId: z.string(), tripNumber: z.string() }))
          .openapi({ description: "Trips whose pay can't be worked out, which are not accrued" }),
      })
      .openapi({ description: "Driver pay earned and on no statement by then: accrued by the close" }),
    checks: z.array(CheckRow),
  })
  .openapi("AccountingCloseChecklist");

const Amounts = z.array(
  z.object({ accountId: z.string(), number: z.string(), name: z.string(), amount: money }),
);
const TrialBalance = z
  .object({
    notPosted,
    asOf: z.string(),
    basis: z.enum(BOOK_BASES),
    accounts: z.array(
      z.object({
        accountId: z.string(),
        number: z.string(),
        name: z.string(),
        type: z.enum(ACCOUNT_TYPES),
        debit: money,
        credit: money,
      }),
    ),
    totals: z.object({ debit: money, credit: money }),
  })
  .openapi("TrialBalance");
const BalanceSheet = z
  .object({
    notPosted,
    asOf: z.string(),
    basis: z.enum(BOOK_BASES),
    assets: z.object({ accounts: Amounts, total: money }),
    liabilities: z.object({ accounts: Amounts, total: money }),
    equity: z.object({
      accounts: Amounts,
      currentEarnings: money.openapi({ description: "This fiscal year's profit so far" }),
      total: money,
    }),
    liabilitiesAndEquity: money,
  })
  .openapi("BalanceSheet");
const PlColumn = z.object({
  key: z.string().nullable().openapi({ description: "The month, or the record's id; null: not told apart" }),
  name: z.string().nullable(),
  income: money,
  expenses: money,
  net: money,
  miles: z.number().nullable().openapi({ description: "Loaded and empty miles of trips that ended then" }),
  incomePerMile: z.number().nullable(),
  expensesPerMile: z.number().nullable(),
  netPerMile: z.number().nullable(),
});
const PlAccounts = z.array(
  z.object({
    accountId: z.string(),
    number: z.string(),
    name: z.string(),
    amount: money,
    by: z.array(z.object({ key: z.string().nullable(), amount: money })).optional(),
  }),
);
const ProfitAndLoss = z
  .object({
    notPosted,
    from: z.string(),
    to: z.string(),
    basis: z.enum(BOOK_BASES),
    groupBy: z.enum(PL_GROUPS),
    income: PlAccounts,
    expenses: PlAccounts,
    groups: z.array(PlColumn),
    total: PlColumn,
  })
  .openapi("ProfitAndLoss");

const AccountLedger = z
  .object({
    notPosted,
    account: Account,
    from: z.string(),
    to: z.string(),
    basis: z.enum(BOOK_BASES),
    openingBalance: money.openapi({ description: "Before from" }),
    items: z.array(
      z.object({
        entryId: z.string(),
        number: z.number().int(),
        entryOn: z.string(),
        belongsOn: z.string(),
        kind: z.string(),
        memo: z.string(),
        description: z.string().nullable(),
        source: Source,
        debit: money,
        credit: money,
        balance: money.openapi({ description: "After this line" }),
        ...dims,
      }),
    ),
    nextCursor: z.string().nullable(),
  })
  .openapi("AccountLedger");

const Export = z
  .object({
    id: z.string(),
    number: z.number().int(),
    through: z.string(),
    basis: z.enum(BOOK_BASES),
    entryCount: z.number().int(),
    createdBy: z.string(),
    createdAt: instant,
  })
  .openapi("LedgerExport");

const month = z.number().int().min(1).max(12);
const settings = {
  fiscalYearStartMonth: month.optional(),
  basis: z.enum(BOOK_BASES).optional(),
  accrueRevenue: z.boolean().optional().openapi({ description: "Closing accrues revenue not billed yet" }),
  accrueDriverPay: z
    .boolean()
    .optional()
    .openapi({ description: "Closing accrues driver pay not settled yet" }),
};
const OpenBody = z
  .object({
    startsOn: day.openapi({
      description:
        "What happened before it only makes opening balances, dated the day before. Usually the first day of a " +
        "fiscal year or month",
    }),
    ...settings,
  })
  .strict()
  .openapi("AccountingBooksOpen");
const BooksPatch = z
  .object({ startsOn: day.optional(), ...settings })
  .strict()
  .openapi("AccountingBooksPatch");
const accountBody = {
  number: accountNumber,
  name: singleLine(100),
  type: z.enum(ACCOUNT_TYPES),
  description: multiLine(500).nullable(),
};
const AccountCreate = z
  .object({ ...accountBody, description: accountBody.description.optional() })
  .strict()
  .openapi("LedgerAccountCreate");
const AccountPatchBody = z
  .object({
    number: accountBody.number.optional(),
    name: accountBody.name.optional(),
    type: accountBody.type.optional(),
    description: accountBody.description.optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .openapi("LedgerAccountPatch");
const RuleBody = z
  .object({
    accountId: idField,
    from: day.optional().openapi({
      description: "Left out: from the beginning, or from the first open day once a month is closed",
    }),
  })
  .strict()
  .openapi("PostingRuleSet");
const ManualLineBody = z
  .object({
    accountId: idField,
    debit: amount.optional(),
    credit: amount.optional(),
    description: multiLine(500).nullable().optional(),
    customerId: idField.nullable().optional(),
    driverId: idField.nullable().optional(),
    truckId: idField.nullable().optional(),
    trailerId: idField.nullable().optional(),
    tripId: idField.nullable().optional(),
    loadId: idField.nullable().optional(),
    factorId: idField.nullable().optional(),
  })
  .strict()
  .refine((l) => (l.debit === undefined) !== (l.credit === undefined), "give debit or credit, not both");
const lineCents = (l: { debit?: number | undefined; credit?: number | undefined }) =>
  Math.round((l.debit ?? 0) * 100) - Math.round((l.credit ?? 0) * 100);
const EntryBody = z
  .object({
    entryOn: day,
    memo: singleLine(500),
    basis: z
      .enum(LINE_BASES)
      .default("both")
      .openapi({ description: "accrual or cash for an entry that belongs to only one of them" }),
    lines: z.array(ManualLineBody).min(2).max(500),
  })
  .strict()
  .refine((e) => e.lines.reduce((a, l) => a + lineCents(l), 0) === 0, {
    message: "debits and credits must be equal",
    path: ["lines"],
  })
  .openapi("LedgerEntryCreate");
const ReverseBody = z
  .object({
    entryOn: day.optional().openapi({ description: "Left out: the entry's own day, or the first open day" }),
    memo: singleLine(500).optional(),
  })
  .strict()
  .openapi("LedgerEntryReverse");
const CloseBody = z
  .object({
    through: day
      .optional()
      .openapi({ description: "The last day of a month; left out: the next one to close" }),
    note: multiLine(1000).nullable().optional(),
  })
  .strict()
  .openapi("AccountingCloseCreate");
const ReopenBody = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("AccountingReopen");
const ExportBody = z
  .object({ through: day, basis: z.enum(BOOK_BASES).optional() })
  .strict()
  .openapi("LedgerExportCreate");

const Id = z.object({ id: z.string() });
const basisQuery = z.enum(BOOK_BASES).optional().openapi({ description: "Left out: the books' own" });
const asOfQuery = z.object({
  asOf: day.optional().openapi({ description: "Left out: today" }),
  basis: basisQuery,
});
const EntryList = listParamsSchema.extend({
  from: day.optional(),
  to: day.optional(),
  kind: z.enum(ENTRY_KINDS).optional(),
  sourceKind: z.enum(SOURCE_KINDS).optional(),
  sourceId: idField.optional(),
  accountId: idField.optional(),
  q: z.string().trim().min(1).max(200).optional().openapi({ description: "Text in the memo" }),
  late: z
    .enum(["true", "false"])
    .transform((v) => v === "true")
    .optional()
    .openapi({ description: "true: entries dated after the day they are about, whose month was closed" }),
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const READ = SCOPE.accountingRead;
const WRITE = SCOPE.accountingWrite;
const route = <R extends Omit<Parameters<typeof createRoute>[0], "middleware" | "tags">>(
  r: R,
  scope: Scope,
) =>
  classifyRoute(createRoute({ tags: ["accounting"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });
const NOT_OPEN = "The books are not open (books-not-open)";
const notOpen = problemResponse(NOT_OPEN);
const state = (what: string) => problemResponse(`${NOT_OPEN}, or ${what} (accounting-state)`);
const badRequest = problemResponse("A field is invalid (validation)");
const missing = (what: string) => problemResponse(`No such ${what} (not-found)`);
const badLink = {
  ...keyResponses,
  422: problemResponse(
    "An account or record that does not exist or is archived (link-unavailable), or the Idempotency-Key was used " +
      "for another request (idempotency-mismatch)",
  ),
};

const bookRoute = route(
  {
    method: "get",
    path: "/v1/accounting/books",
    operationId: "accounting.getBooks",
    summary: "The books' settings, how far they are closed and what is waiting to post",
    responses: { 200: { description: "The books", content: json(Books) }, 409: notOpen },
  },
  READ,
);
const openRoute = route(
  {
    method: "post",
    path: "/v1/accounting/books",
    operationId: "accounting.openBooks",
    summary: "Open the books",
    description:
      "Makes a chart of accounts for trucking and its posting rules, then posts every invoice, payment, expense, " +
      "driver statement, advance, escrow and factoring entry there is, and each one from now on. Done once; the " +
      `first posting goes on in the background. ${IDEMPOTENT}`,
    request: { body: { content: json(OpenBody), required: true } },
    responses: {
      201: { description: "Open", content: json(Books) },
      400: badRequest,
      409: problemResponse("The books are open already (accounting-state)"),
      ...keyResponses,
    },
  },
  WRITE,
);
const patchBooksRoute = route(
  {
    method: "patch",
    path: "/v1/accounting/books",
    operationId: "accounting.updateBooks",
    summary: "Change the books' settings",
    description: `startsOn moves only while no month is closed; everything is posted again for it. ${IDEMPOTENT}`,
    request: { body: { content: json(BooksPatch), required: true } },
    responses: {
      200: { description: "Changed", content: json(Books) },
      400: badRequest,
      409: state("startsOn can't move"),
      ...keyResponses,
    },
  },
  WRITE,
);
const accountsRoute = route(
  {
    method: "get",
    path: "/v1/accounting/accounts",
    operationId: "accounting.listAccounts",
    summary: "The chart of accounts, by number",
    request: { query: z.object({ archived: archivedFilter }) },
    responses: {
      200: { description: "Accounts", content: json(z.object({ items: z.array(Account) })) },
      409: notOpen,
    },
  },
  READ,
);
const createAccountRoute = route(
  {
    method: "post",
    path: "/v1/accounting/accounts",
    operationId: "accounting.createAccount",
    summary: "Add an account",
    description: IDEMPOTENT,
    request: { body: { content: json(AccountCreate), required: true } },
    responses: {
      201: { description: "Added", content: json(Account) },
      400: badRequest,
      409: state("another account has the number"),
      ...keyResponses,
    },
  },
  WRITE,
);
const patchAccountRoute = route(
  {
    method: "patch",
    path: "/v1/accounting/accounts/{id}",
    operationId: "accounting.updateAccount",
    summary: "Rename, renumber or archive an account",
    description: `The type changes only while nothing uses the account. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(AccountPatchBody), required: true } },
    responses: {
      200: { description: "Changed", content: json(Account) },
      400: badRequest,
      404: missing("account"),
      409: state("the number is taken, or a posting rule or the server uses the account"),
      ...keyResponses,
    },
  },
  WRITE,
);
const accountLedgerRoute = route(
  {
    method: "get",
    path: "/v1/accounting/accounts/{id}/ledger",
    operationId: "accounting.accountLedger",
    summary: "One account's lines with a running balance",
    description: "Oldest first. Income and expenses start again each fiscal year.",
    request: {
      params: Id,
      query: listParamsSchema.extend({
        from: day.optional().openapi({ description: "Left out: the fiscal year's first day" }),
        to: day.optional().openapi({ description: "Left out: today" }),
        basis: basisQuery,
      }),
    },
    responses: {
      200: { description: "The account's lines", content: json(AccountLedger) },
      400: problemResponse("A field is invalid (validation), or the cursor (invalid-cursor)"),
      404: missing("account"),
      409: notOpen,
    },
  },
  READ,
);
const rulesRoute = route(
  {
    method: "get",
    path: "/v1/accounting/rules",
    operationId: "accounting.listRules",
    summary: "Which account each kind of movement posts to",
    responses: {
      200: { description: "Rules", content: json(z.object({ items: z.array(Rule) })) },
      409: notOpen,
    },
  },
  READ,
);
const setRuleRoute = route(
  {
    method: "put",
    path: "/v1/accounting/rules/{key}",
    operationId: "accounting.setRule",
    summary: "Post a kind of movement to another account",
    description:
      "From a day on. What is posted already on or after that day moves with it; closed months keep what they had. " +
      IDEMPOTENT,
    request: {
      params: z.object({ key: z.enum(RULE_KEYS as [string, ...string[]]) }),
      body: { content: json(RuleBody), required: true },
    },
    responses: {
      200: { description: "Every rule as it is now", content: json(z.object({ items: z.array(Rule) })) },
      400: badRequest,
      409: state(
        "the rule is fixed, the day is closed, or the account is of the wrong type or follows records",
      ),
      ...badLink,
    },
  },
  WRITE,
);
const entriesRoute = route(
  {
    method: "get",
    path: "/v1/accounting/entries",
    operationId: "accounting.listEntries",
    summary: "The journal, newest first",
    request: { query: EntryList },
    responses: {
      200: {
        description: "Entries",
        content: json(z.object({ items: z.array(Entry), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A filter is invalid (validation), or the cursor (invalid-cursor)"),
      409: notOpen,
    },
  },
  READ,
);
const entryRoute = route(
  {
    method: "get",
    path: "/v1/accounting/entries/{id}",
    operationId: "accounting.getEntry",
    summary: "One entry",
    request: { params: Id },
    responses: { 200: { description: "The entry", content: json(Entry) }, 404: missing("entry") },
  },
  READ,
);
const createEntryRoute = route(
  {
    method: "post",
    path: "/v1/accounting/entries",
    operationId: "accounting.createEntry",
    summary: "Write a journal entry",
    description:
      "For what no record says: loans, depreciation, owner's draws, opening balances (dated the day before the " +
      `books start). An account that follows records takes none. Never changed after: reverse it instead. ${IDEMPOTENT}`,
    request: { body: { content: json(EntryBody), required: true } },
    responses: {
      201: { description: "Written", content: json(Entry) },
      400: badRequest,
      409: state("the day is closed or before the books, or an account follows records"),
      ...badLink,
    },
  },
  WRITE,
);
const reverseRoute = route(
  {
    method: "post",
    path: "/v1/accounting/entries/{id}/reverse",
    operationId: "accounting.reverseEntry",
    summary: "Reverse an entry written by hand",
    description: `An entry posted from a record follows the record: change that. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(ReverseBody), required: true } },
    responses: {
      201: { description: "The reversal", content: json(Entry) },
      400: badRequest,
      404: missing("entry"),
      409: state("it is reversed already, is not a manual entry, or the day is closed"),
      ...keyResponses,
    },
  },
  WRITE,
);
const checklistRoute = route(
  {
    method: "get",
    path: "/v1/accounting/close",
    operationId: "accounting.closeChecklist",
    summary: "What to look at before closing a month",
    request: {
      query: z.object({
        through: day.optional().openapi({ description: "Left out: the next month to close" }),
      }),
    },
    responses: {
      200: { description: "The checklist", content: json(Checklist) },
      400: badRequest,
      409: notOpen,
    },
  },
  READ,
);
const closeRoute = route(
  {
    method: "post",
    path: "/v1/accounting/close",
    operationId: "accounting.close",
    summary: "Close the books through the end of a month",
    description:
      "Accrues revenue delivered and not billed and driver pay earned and not on a statement, taken back out the " +
      "next day. After it nothing is dated in the month: a later change to one of its records is dated the first " +
      `open day, with the day it belongs to. ${IDEMPOTENT}`,
    request: { body: { content: json(CloseBody), required: true } },
    responses: {
      201: { description: "Closed", content: json(Close) },
      400: badRequest,
      409: state("the month can't be closed"),
      ...keyResponses,
    },
  },
  WRITE,
);
const reopenRoute = route(
  {
    method: "post",
    path: "/v1/accounting/reopen",
    operationId: "accounting.reopen",
    summary: "Reopen the last month closed",
    description:
      "Takes its accruals back out, and moves changes that had to wait back to their own days. To reach an " +
      `earlier month, reopen again. ${IDEMPOTENT}`,
    request: { body: { content: json(ReopenBody), required: true } },
    responses: {
      200: { description: "Reopened", content: json(Close) },
      400: badRequest,
      409: state("no month is closed"),
      ...keyResponses,
    },
  },
  WRITE,
);
const closesRoute = route(
  {
    method: "get",
    path: "/v1/accounting/closes",
    operationId: "accounting.listCloses",
    summary: "Each close and reopening, latest first",
    responses: {
      200: { description: "Closes", content: json(z.object({ items: z.array(Close) })) },
      409: notOpen,
    },
  },
  READ,
);
const report = <P extends string, T extends z.ZodTypeAny, Q extends z.ZodObject>(
  path: P,
  id: string,
  said: { summary: string; description?: string },
  query: Q,
  body: T,
) => ({
  method: "get" as const,
  path,
  operationId: `accounting.${id}`,
  ...said,
  request: { query },
  responses: {
    200: { description: "The report", content: json(body) },
    400: badRequest,
    409: notOpen,
  },
});
const trialBalanceRoute = route(
  report(
    "/v1/accounting/reports/trial-balance",
    "trialBalance",
    {
      summary: "Every account's balance at the end of a day",
      description: "Income and expenses since the fiscal year began; earlier profit is in retained earnings.",
    },
    asOfQuery,
    TrialBalance,
  ),
  READ,
);
const balanceSheetRoute = route(
  report(
    "/v1/accounting/reports/balance-sheet",
    "balanceSheet",
    {
      summary: "What the fleet owns and owes on a day",
    },
    asOfQuery,
    BalanceSheet,
  ),
  READ,
);
const plRoute = route(
  report(
    "/v1/accounting/reports/profit-and-loss",
    "profitAndLoss",
    {
      summary: "Income and expenses over a period, by month, customer, truck or driver",
      description:
        "By truck or driver, a load's revenue goes to the trips that carried it, by loaded miles, and to a team " +
        "in halves. Per-mile figures use the loaded and empty miles of trips that ended in the period.",
    },
    z.object({
      from: day.optional().openapi({ description: "Left out: the fiscal year's first day" }),
      to: day.optional().openapi({ description: "Left out: today" }),
      basis: basisQuery,
      groupBy: z.enum(PL_GROUPS).default("none"),
    }),
    ProfitAndLoss,
  ),
  READ,
);
const checksRoute = route(
  report(
    "/v1/accounting/checks",
    "checks",
    {
      summary: "Whether the books agree with the records behind them",
      description:
        "Receivables, customer credit, driver advances, expenses to settle, driver pay, escrow and factoring, " +
        "each worked out again from its own records on the accrual basis.",
    },
    z.object({ asOf: asOfQuery.shape.asOf }),
    z.object({ notPosted, asOf: z.string(), items: z.array(CheckRow) }),
  ),
  READ,
);
const exportRoute = route(
  {
    method: "post",
    path: "/v1/accounting/exports",
    operationId: "accounting.createExport",
    summary: "Take every entry not exported yet, for books kept elsewhere",
    description: `An entry goes in one batch per basis, so nothing is carried over twice. Download the batch as CSV. ${IDEMPOTENT}`,
    request: { body: { content: json(ExportBody), required: true } },
    responses: {
      201: { description: "The batch", content: json(Export) },
      400: badRequest,
      409: state("there is nothing new to export"),
      ...keyResponses,
    },
  },
  WRITE,
);
const exportsRoute = route(
  {
    method: "get",
    path: "/v1/accounting/exports",
    operationId: "accounting.listExports",
    summary: "Export batches, latest first",
    request: { query: listParamsSchema },
    responses: {
      200: {
        description: "Batches",
        content: json(z.object({ items: z.array(Export), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("The cursor is invalid (invalid-cursor)"),
    },
  },
  READ,
);
const exportCsvRoute = route(
  {
    method: "get",
    path: "/v1/accounting/exports/{id}/csv",
    operationId: "accounting.exportCsv",
    summary: "A batch as CSV, a row a line",
    description: "The same batch gives the same rows again; only names follow a renamed account or record.",
    request: { params: Id },
    responses: {
      200: { description: "The rows", content: { "text/csv": { schema: z.string() } } },
      404: missing("batch"),
    },
  },
  READ,
);

const INT_MAX = 2_147_483_647;
const numberCursor = z.object({ n: z.number().int().min(0).max(INT_MAX) });
const ledgerCursor = z.object({
  on: day,
  number: z.number().int().min(0).max(INT_MAX),
  position: z.number().int().min(0).max(INT_MAX),
});
function decoded<T>(schema: z.ZodType<T>, cursor: string | undefined): T | undefined {
  if (cursor === undefined) return undefined;
  const parsed = schema.safeParse(decodeCursor(cursor));
  if (!parsed.success) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  return parsed.data;
}
const outOfOrder = () =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: [{ path: "to", message: "must not be before from" }],
  });

export function mountAccountingRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const { db } = deps;
  const run = async <T>(
    c: Context<PrincipalEnv>,
    status: 200 | 201,
    fn: (tx: Tx, current: SignedIn) => Promise<T>,
    scope: Scope = SCOPE.accountingWrite,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    const { body } = await replayOrRun(
      db,
      c.req.header("idempotency-key"),
      p,
      c.req.method,
      c.req.path,
      async (tx, current) => ({ status, body: await fn(tx, current) }),
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return body as T;
  };
  // The books, once what is waiting is posted. A first posting too long for
  // one request goes on in the background; `posting` says so.
  const current = async (): Promise<BookRow> => {
    const book = await findBook(db);
    if (!book) throw booksNotOpen();
    await drain(db, 10);
    return (await findBook(db)) ?? book;
  };
  // A report reads the books at one moment, however many queries it takes.
  const reading = <T extends object>(fn: (tx: Tx) => Promise<T>): Promise<T & { notPosted: number }> =>
    db.transaction(
      async (tx) => {
        const { waiting, failed } = await pendingCounts(tx);
        return { notPosted: waiting + failed, ...(await fn(tx)) };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  const today = () => fleetToday(db, new Date());
  const booksView = async (tx: Pick<Tx, "select">, book: BookRow) => ({
    ...presentBook(book),
    posting: {
      ...(await pendingCounts(tx)),
      failures: (await failures(tx)).map((f) => ({
        source: { kind: f.sourceKind, id: f.sourceId },
        error: f.error ?? "",
        at: (f.failedAt ?? f.createdAt).toISOString(),
      })),
    },
  });

  app.openapi(bookRoute, async (c) => c.json(await booksView(db, await current()), 200));
  app.openapi(openRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(await run(c, 201, async (tx, by) => booksView(tx, await openBooks(tx, by, input))), 201);
  });
  app.openapi(patchBooksRoute, async (c) => {
    const input = c.req.valid("json");
    return c.json(await run(c, 200, async (tx, by) => booksView(tx, await updateBooks(tx, by, input))), 200);
  });

  app.openapi(accountsRoute, async (c) => {
    if (!(await findBook(db))) throw booksNotOpen();
    const rows = await listAccounts(db, c.req.valid("query").archived);
    return c.json({ items: rows.map(presentAccount) }, 200);
  });
  app.openapi(createAccountRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await run(c, 201, async (tx, by) =>
      presentAccount(await createAccount(tx, by, { ...input, description: input.description ?? null })),
    );
    return c.json(body, 201);
  });
  app.openapi(patchAccountRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { archived, ...given } = c.req.valid("json");
    const input = Object.fromEntries(Object.entries(given).filter(([, v]) => v !== undefined));
    const body = await run(c, 200, async (tx, by) => {
      const row = id
        ? await updateAccount(tx, by, id, { ...input, archived }, await fleetToday(tx, new Date()))
        : undefined;
      if (!row) throw notFound("Account not found");
      return presentAccount(row);
    });
    return c.json(body, 200);
  });
  app.openapi(accountLedgerRoute, async (c) => {
    const book = await current();
    const id = idOf(c.req.valid("param").id);
    const account = id ? await findAccount(db, id) : undefined;
    if (!account) throw notFound("Account not found");
    const q = c.req.valid("query");
    const to = q.to ?? (await today());
    const from = q.from ?? fiscalYearStart(to, book.fiscalYearStartMonth);
    if (from > to) throw outOfOrder();
    const basis = q.basis ?? book.basis;
    const after: LedgerCursor | undefined = decoded(ledgerCursor, q.cursor);
    const { openingBalance, rows, notPosted } = await reading((tx) =>
      accountLedger(tx, book, account, {
        from,
        to,
        basis,
        limit: q.limit,
        after,
      }),
    );
    const more = rows.length > q.limit;
    const shown = rows.slice(0, q.limit);
    const last = shown.at(-1);
    return c.json(
      {
        notPosted,
        account: presentAccount(account),
        from,
        to,
        basis,
        openingBalance,
        items: shown.map(({ position: _, ...r }) => r),
        nextCursor:
          more && last
            ? encodeCursor({ on: last.entryOn, number: last.number, position: last.position })
            : null,
      },
      200,
    );
  });

  const rulesView = async (tx: Pick<Tx, "select">) => ({
    items: (await listRules(tx)).map((r) => presentRule(r, FROM_THE_START)),
  });
  app.openapi(rulesRoute, async (c) => {
    if (!(await findBook(db))) throw booksNotOpen();
    return c.json(await rulesView(db), 200);
  });
  app.openapi(setRuleRoute, async (c) => {
    const { key } = c.req.valid("param");
    const input = c.req.valid("json");
    const body = await run(c, 200, async (tx, by) => {
      await setRule(tx, by, { key, ...input });
      return rulesView(tx);
    });
    return c.json(body, 200);
  });

  app.openapi(entriesRoute, async (c) => {
    await current();
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listEntries(db, { ...q, before: decoded(numberCursor, cursor)?.n });
    const { items, nextCursor } = page(rows, q.limit, (r) => ({ n: r.number }));
    return c.json({ items: items.map(presentEntry), nextCursor }, 200);
  });
  app.openapi(entryRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findEntry(db, id) : undefined;
    if (!row) throw notFound("Entry not found");
    return c.json(presentEntry(row), 200);
  });
  app.openapi(createEntryRoute, async (c) => {
    const { lines, ...input } = c.req.valid("json");
    const body = await run(c, 201, async (tx, by) =>
      presentEntry(
        await createManualEntry(tx, by, {
          ...input,
          lines: lines.map(({ debit, credit, ...l }) => ({ ...l, cents: lineCents({ debit, credit }) })),
        }),
      ),
    );
    return c.json(body, 201);
  });
  app.openapi(reverseRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(c, 201, async (tx, by) => {
      const row = id ? await reverseManualEntry(tx, by, id, input) : undefined;
      if (!row) throw notFound("Entry not found");
      return presentEntry(row);
    });
    return c.json(body, 201);
  });

  app.openapi(checklistRoute, async (c) => {
    const book = await current();
    const through = c.req.valid("query").through ?? nextClose(book);
    const now = await today();
    return c.json(await reading((tx) => checklist(tx, book, through, now)), 200);
  });
  app.openapi(closeRoute, async (c) => {
    // What is waiting posts first, outside the close, so a long queue does not
    // hold one transaction open; the close posts whatever came since.
    if (await findBook(db)) await drain(db);
    const input = c.req.valid("json");
    const body = await run(c, 201, async (tx, by) =>
      presentClose(await closeThrough(tx, by, input, await fleetToday(tx, new Date()))),
    );
    return c.json(body, 201);
  });
  app.openapi(reopenRoute, async (c) => {
    const { reason } = c.req.valid("json");
    return c.json(await run(c, 200, async (tx, by) => presentClose(await reopen(tx, by, reason))), 200);
  });
  app.openapi(closesRoute, async (c) => {
    if (!(await findBook(db))) throw booksNotOpen();
    return c.json({ items: (await listCloses(db)).map(presentClose) }, 200);
  });

  app.openapi(trialBalanceRoute, async (c) => {
    const book = await current();
    const q = c.req.valid("query");
    const asOf = q.asOf ?? (await today());
    return c.json(await reading((tx) => trialBalance(tx, book, asOf, q.basis ?? book.basis)), 200);
  });
  app.openapi(balanceSheetRoute, async (c) => {
    const book = await current();
    const q = c.req.valid("query");
    const asOf = q.asOf ?? (await today());
    return c.json(await reading((tx) => balanceSheet(tx, book, asOf, q.basis ?? book.basis)), 200);
  });
  app.openapi(plRoute, async (c) => {
    const book = await current();
    const q = c.req.valid("query");
    const to = q.to ?? (await today());
    const from = q.from ?? fiscalYearStart(to, book.fiscalYearStartMonth);
    if (from > to) throw outOfOrder();
    const body = await reading((tx) =>
      profitAndLoss(tx, { from, to, basis: q.basis ?? book.basis, groupBy: q.groupBy }),
    );
    return c.json(body, 200);
  });
  app.openapi(checksRoute, async (c) => {
    const book = await current();
    const asOf = c.req.valid("query").asOf ?? (await today());
    if (asOf < dayAfter(book.startsOn, -1)) {
      throw new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
        errors: [{ path: "asOf", message: `the books start on ${book.startsOn}` }],
      });
    }
    return c.json(await reading(async (tx) => ({ asOf, items: await checks(tx, asOf) })), 200);
  });

  app.openapi(exportRoute, async (c) => {
    if (await findBook(db)) await drain(db);
    const input = c.req.valid("json");
    return c.json(await run(c, 201, async (tx, by) => presentExport(await createExport(tx, by, input))), 201);
  });
  app.openapi(exportsRoute, async (c) => {
    const q = c.req.valid("query");
    const rows = await listExports(db, q.limit, decoded(numberCursor, q.cursor)?.n);
    const { items, nextCursor } = page(rows, q.limit, (r) => ({ n: r.number }));
    return c.json({ items: items.map(presentExport), nextCursor }, 200);
  });
  app.openapi(exportCsvRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const batch = id ? await findExport(db, id) : undefined;
    if (!batch) throw notFound("Export not found");
    return c.body(csv(await exportRows(db, batch)), 200, {
      "content-type": "text/csv; charset=utf-8",
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="journal-${batch.number}-${batch.basis}-${batch.through}.csv"`,
    });
  });
}
