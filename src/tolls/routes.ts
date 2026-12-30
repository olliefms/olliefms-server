import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  TOLL_CHARGE_KINDS,
  TOLL_COLUMNS,
  TOLL_FLAGS,
  TOLL_MATCHES,
  TOLL_REVIEWS,
  type TollCsvFormat,
} from "../db/schema/index.js";
import { findDocument } from "../documents/store.js";
import { fleetToday, fleetZone } from "../fleet/common.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { problemResponse, singleLine, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeCursor, decodeIdCursor, listParamsSchema, page, pageSchema } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { localDay } from "../ifta/distance.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDocument } from "../policy/documents.js";
import { expenseListFilter } from "../policy/expenses.js";
import {
  presentBooked,
  presentTollAccount,
  presentTollCharge,
  presentTollImport,
  presentTollPayment,
  presentTollTag,
} from "../policy/tolls.js";
import { attachTolls, bookTolls, detachTolls } from "./book.js";
import { exactly, MAX_TOLLS, readTolls, TollCsvError, type TollFile, type TollLine } from "./csv.js";
import {
  addPayment,
  createAccount,
  createTag,
  deleteTag,
  findAccount,
  importTolls,
  listAccounts,
  listCharges,
  listImports,
  listPayments,
  listTags,
  matchAgain,
  removePayment,
  type SpanInput,
  sortTolls,
  TOLL_GROUPS,
  tollTotals,
  undoImport,
  updateAccount,
  updateCharge,
  updateTag,
} from "./store.js";

// Tolls over HTTP (docs/design/tolls.md, docs/operations/tolls.md).

const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
const day = z.iso.date().refine((v) => v >= "2000-01-01" && v <= "2199-12-31", "must be from 2000 to 2199");
const moment = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v));
const instant = z.string().datetime();
const signed = z.number().min(-1_000_000).max(1_000_000).refine(twoPlaces, "at most two decimal places");
const nonzero = signed.refine((n) => Math.abs(n) >= 0.01, "must not be zero");
const money = z.number();
const nullableId = idField.nullable();

const column = z.union([singleLine(100), z.number().int().min(1).max(200)]);
const Columns = z
  .object(
    Object.fromEntries(TOLL_COLUMNS.map((k) => [k, column.optional()])) as Record<
      (typeof TOLL_COLUMNS)[number],
      z.ZodOptional<typeof column>
    >,
  )
  .strict()
  .refine((c) => c.date !== undefined || c.posted !== undefined, "name the date column")
  .refine((c) => c.amount !== undefined, "name the amount column");
const Format = z
  .object({
    columns: Columns.optional().openapi({
      description:
        "Left out: the usual headings are looked for. date may hold the time too; tag may hold a tag or a plate",
    }),
    dates: z.enum(["mdy", "dmy", "ymd"]).optional().openapi({ description: "How 01/02/2026 is read (mdy)" }),
    negative: z.boolean().optional().openapi({
      description:
        "true: tolls are below zero in the file. Left out: as the last file, else worked out, or asked for when it is unclear",
    }),
  })
  .strict()
  .openapi("TollCsvFormat");

const Account = z
  .object({
    id: z.string(),
    name: z.string(),
    accountNumber: z.string().nullable(),
    timezone: z
      .string()
      .nullable()
      .openapi({ description: "Whose clock its files use; null: the company's" }),
    archived: z.boolean(),
    charged: money.openapi({ description: "All its tolls and fees, less money back" }),
    paidIn: money,
    balance: money.openapi({ description: "Paid in less charged: what a prepaid account holds" }),
    csvFormat: z.union([Format, z.null()]).openapi({
      description: "How its last file was read; used when none is given",
    }),
    createdBy: z.string(),
    createdAt: instant,
    updatedAt: instant,
  })
  .openapi("TollAccount");
const accountShape = {
  name: singleLine(100),
  accountNumber: optionalLine(60),
  timezone: timeZone.nullable(),
};
const AccountCreate = z
  .object({
    name: accountShape.name.openapi({ description: "The toll company or service, such as Bestpass" }),
    accountNumber: accountShape.accountNumber.optional(),
    timezone: accountShape.timezone.optional(),
  })
  .strict()
  .openapi("TollAccountCreate");
const AccountPatch = z
  .object({
    name: accountShape.name.optional(),
    accountNumber: accountShape.accountNumber.optional(),
    timezone: accountShape.timezone.optional(),
    archived: z.boolean().optional(),
  })
  .strict()
  .openapi("TollAccountPatch");

const Tag = z
  .object({
    id: z.string(),
    accountId: z.string(),
    number: z.string(),
    note: z.string().nullable(),
    vehicles: z
      .array(
        z.object({
          truckId: z.string().nullable(),
          trailerId: z.string().nullable(),
          from: instant.nullable().openapi({ description: "null: since always" }),
          until: instant.nullable().openapi({ description: "null: still" }),
        }),
      )
      .openapi({ description: "What it was in, and when, oldest first" }),
    createdBy: z.string(),
    createdAt: instant,
    updatedAt: instant,
  })
  .openapi("TollTag");
const vehicles = z
  .array(
    z
      .object({
        truckId: nullableId.optional(),
        trailerId: nullableId.optional(),
        from: moment.nullable().optional(),
        until: moment.nullable().optional(),
      })
      .strict(),
  )
  .max(100)
  .openapi({
    description:
      "The whole list: each a truck or a trailer, one at a time. Tolls not in an expense yet are matched again",
  });
const TagCreate = z
  .object({
    accountId: idField,
    number: singleLine(60),
    note: optionalLine(500).optional(),
    vehicles: vehicles.optional(),
  })
  .strict()
  .openapi("TollTagCreate");
const TagPatch = z
  .object({
    number: singleLine(60).optional(),
    note: optionalLine(500).optional(),
    vehicles: vehicles.optional(),
  })
  .strict()
  .openapi("TollTagPatch");

const counts = {
  added: z.number().int(),
  known: z.number().int().openapi({ description: "There already, so not added again" }),
  changed: z.number().int().openapi({ description: "Of the known: given the file's new amount" }),
  differs: z.number().int().openapi({
    description: "Of the known: another amount now, left alone because an expense counts them",
  }),
  payments: z.number().int().openapi({ description: "Payments into the account, new ones" }),
};
const Import = z
  .object({
    id: z.string(),
    accountId: z.string(),
    name: z.string().nullable(),
    statementNumber: z.string().nullable(),
    statementOn: z.string().nullable(),
    dueOn: z.string().nullable(),
    amountDue: money.nullable(),
    documentId: z.string().nullable(),
    total: money.openapi({ description: "Every charge in the file, to hold against amountDue" }),
    ...counts,
    createdBy: z.string(),
    createdAt: instant,
  })
  .openapi("TollImport");
const Line = z
  .object({
    kind: z.enum(TOLL_CHARGE_KINDS).default("toll"),
    amount: nonzero.openapi({ description: "What it cost; below zero: money back" }),
    occurredOn: day.optional(),
    occurredAt: moment.optional().openapi({ description: "Give this or occurredOn" }),
    enteredAt: moment.optional(),
    postedOn: day.optional(),
    agency: optionalLine(100).optional(),
    entryPlaza: optionalLine(200).optional(),
    exitPlaza: optionalLine(200).optional(),
    lane: optionalLine(30).optional(),
    vehicleClass: optionalLine(50).optional(),
    tagNumber: optionalLine(60).optional(),
    plate: optionalLine(30).optional(),
    plateState: optionalLine(3).optional(),
    unitNumber: optionalLine(50).optional(),
    reference: optionalLine(100).optional().openapi({ description: "The service's own id of the toll" }),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .strict()
  .refine((l) => l.occurredOn !== undefined || l.occurredAt !== undefined, "give occurredAt or occurredOn")
  .refine((l) => (l.lat === undefined) === (l.lng === undefined), "give lat and lng, or neither");
const fileShape = {
  csv: z.string().min(1).max(900_000).optional().openapi({ description: "The file's text" }),
  format: Format.optional().openapi({ description: "Left out: as the account's last file was read" }),
  lines: z.array(Line).min(1).max(MAX_TOLLS).optional().openapi({ description: "Instead of csv" }),
};
const ImportCreate = z
  .object({
    ...fileShape,
    name: optionalLine(200).optional().openapi({ description: "The file's name" }),
    statementNumber: optionalLine(60).optional(),
    statementOn: day.nullable().optional(),
    dueOn: day.nullable().optional(),
    amountDue: signed.nullable().optional(),
    documentId: nullableId.optional().openapi({ description: "The statement itself, uploaded before" }),
  })
  .strict()
  .refine((v) => (v.lines === undefined) !== (v.csv === undefined), "give csv or lines, not both")
  .refine((v) => v.csv !== undefined || v.format === undefined, "format goes with csv")
  .openapi("TollImportCreate");
const PreviewBody = z
  .object(fileShape)
  .strict()
  .refine((v) => (v.lines === undefined) !== (v.csv === undefined), "give csv or lines, not both")
  .refine((v) => v.csv !== undefined || v.format === undefined, "format goes with csv")
  .openapi("TollImportPreviewRequest");
const Preview = z
  .object({
    ...counts,
    total: money,
    from: z.string().nullable(),
    to: z.string().nullable(),
    lines: z
      .array(
        z.object({
          kind: z.enum(TOLL_CHARGE_KINDS),
          amount: money,
          occurredOn: z.string(),
          occurredAt: instant.nullable(),
          agency: z.string().nullable(),
          entryPlaza: z.string().nullable(),
          exitPlaza: z.string().nullable(),
          tagNumber: z.string().nullable(),
          plate: z.string().nullable(),
          unitNumber: z.string().nullable(),
        }),
      )
      .openapi({ description: "The first 50 as they were read" }),
  })
  .openapi("TollImportPreview");

const Payment = z
  .object({
    id: z.string(),
    accountId: z.string(),
    importId: z.string().nullable().openapi({ description: "null: entered by hand" }),
    paidOn: z.string(),
    amount: money,
    reference: z.string().nullable(),
    note: z.string().nullable(),
    createdBy: z.string(),
    createdAt: instant,
  })
  .openapi("TollPayment");
const PaymentCreate = z
  .object({
    paidOn: day,
    amount: nonzero.openapi({ description: "Below zero: taken back out" }),
    reference: optionalLine(100).optional(),
    note: optionalLine(200).optional(),
  })
  .strict()
  .openapi("TollPaymentCreate");

const Charge = z
  .object({
    id: z.string(),
    accountId: z.string(),
    importId: z.string(),
    kind: z.enum(TOLL_CHARGE_KINDS),
    amount: money.openapi({ description: "Below zero: money back" }),
    occurredOn: z.string(),
    occurredAt: instant.nullable().openapi({ description: "null: its file gave no time" }),
    enteredAt: instant.nullable(),
    postedOn: z.string().nullable(),
    agency: z.string().nullable(),
    entryPlaza: z.string().nullable(),
    exitPlaza: z.string().nullable(),
    lane: z.string().nullable(),
    vehicleClass: z.string().nullable(),
    tagNumber: z.string().nullable(),
    plate: z.string().nullable(),
    plateState: z.string().nullable(),
    unitNumber: z.string().nullable(),
    reference: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    truckId: z.string().nullable(),
    trailerId: z.string().nullable(),
    driverId: z.string().nullable(),
    tripId: z.string().nullable(),
    expenseId: z.string().nullable().openapi({ description: "The expense that counts it; null: none yet" }),
    matchedBy: z.enum(TOLL_MATCHES).nullable().optional().openapi({
      description: "What named the vehicle. This and the fields after it: with expenses:read",
    }),
    confirmed: z.boolean().optional().openapi({
      description: "The truck's positions put it at the plaza (only when the file says where that is)",
    }),
    flags: z
      .array(z.enum(TOLL_FLAGS))
      .optional()
      .openapi({
        description:
          "What may be wrong. duplicate: charged twice within ten minutes. wrong_vehicle: its tag, plate and unit " +
          "number belong to different vehicles. truck_elsewhere: the truck was over 25 miles away. truck_parked: " +
          "it stood still for hours around it. billed_by_plate: by plate, though a tag was in the vehicle",
      }),
    attached: z.boolean().optional().openapi({
      description: "Put under an expense that was there already, not made into one",
    }),
    review: z.enum(TOLL_REVIEWS).nullable().optional(),
    reviewNote: z.string().nullable().optional(),
    reviewedBy: z.string().nullable().optional(),
    reviewedAt: instant.nullable().optional(),
  })
  .openapi("TollCharge");
const ChargePatch = z
  .object({
    truckId: nullableId.optional(),
    trailerId: nullableId.optional(),
    driverId: nullableId.optional(),
    tripId: nullableId.optional(),
    rematch: z.literal(true).optional().openapi({
      description: "Forget the vehicle a person named and work it out again",
    }),
    review: z.enum(TOLL_REVIEWS).nullable().optional().openapi({
      description:
        "ok: looked at, book it. disputed: with the toll company, and booked once this is taken off",
    }),
    reviewNote: optionalLine(1000).optional(),
  })
  .strict()
  .refine(
    (v) => !v.rematch || [v.truckId, v.trailerId, v.driverId, v.tripId].every((x) => x === undefined),
    "rematch works out the vehicle, driver and trip: don't name them too",
  )
  .openapi("TollChargePatch");

const filterShape = {
  accountId: idField.optional(),
  importId: idField.optional(),
  truckId: idField.optional(),
  trailerId: idField.optional(),
  driverId: idField.optional(),
  tripId: idField.optional(),
};
const ChargeQuery = listParamsSchema.extend({
  ...filterShape,
  expenseId: idField.optional(),
  status: z
    .enum(["open", "booked", "unmatched", "to_check", "disputed"])
    .optional()
    .openapi({
      description:
        "open: in no expense yet. booked: in one. unmatched: open, and no vehicle known; not the " +
        "account's own fees. to_check: open, its vehicle known, and something may be wrong. A disputed toll is in " +
        "neither, so these two hold what tolls.book counts in left. disputed: in an expense or not. With expenses:read:self only open and booked are taken",
    }),
  flag: z.enum(TOLL_FLAGS).optional(),
  from: day.optional(),
  to: day.optional(),
  q: singleLine(100).optional().openapi({ description: "In a plaza, agency, tag, plate, unit or reference" }),
});

const TotalsQuery = z.object({
  ...filterShape,
  from: day,
  to: day,
  groupBy: z.enum(TOLL_GROUPS).default("plaza"),
});
const figures = {
  crossings: z.number().int().openapi({ description: "Tolls, not counting fees and money back" }),
  tolls: money,
  fees: money,
  disputed: money.openapi({ description: "Of both: what is disputed" }),
};
const Totals = z
  .object({
    from: z.string(),
    to: z.string(),
    groupBy: z.enum(TOLL_GROUPS),
    ...figures,
    groups: z
      .array(
        z.object({
          key: z.string().nullable().openapi({
            description:
              "The record's id, the agency, tag number or month; null for a plaza, or when not known",
          }),
          agency: z.string().nullable(),
          entryPlaza: z.string().nullable(),
          exitPlaza: z.string().nullable(),
          ...figures,
        }),
      )
      .openapi({ description: "The dearest first; months in order. At most 500" }),
    more: z.boolean().openapi({ description: "There are more groups than shown; the sums hold them all" }),
  })
  .openapi("TollTotals");

const BookBody = z
  .object({
    accountId: idField.optional(),
    importId: idField.optional(),
    truckId: idField.optional(),
    tripId: idField.optional(),
    from: day.optional(),
    to: day.optional(),
    dryRun: z.boolean().default(false).openapi({ description: "Say what would be made, and make nothing" }),
    evenIfEntered: z.boolean().default(false).openapi({
      description: "Also when a toll expense that may be the same tolls is there already",
    }),
    expectedAmount: money.optional().openapi({
      description:
        "The amount a dry run gave. When it is another by now, nothing is made: 409 toll-state with amount",
    }),
  })
  .strict()
  .openapi("TollBook");
const BookedView = z
  .object({
    groups: z.array(
      z.object({
        expenseId: z.string().nullable().openapi({ description: "null in a dry run" }),
        accountId: z.string(),
        truckId: z.string().nullable(),
        trailerId: z.string().nullable(),
        driverId: z.string().nullable(),
        tripId: z.string().nullable(),
        from: z.string(),
        to: z.string(),
        charges: z.number().int(),
        chargeIds: z.array(z.string()).nullable().openapi({
          description:
            "The tolls it is made of, for tolls.putUnderExpense; null once booked: list them by expenseId",
        }),
        amount: money,
        perhapsEntered: z.array(z.string()).openapi({
          description:
            "Toll expenses with no tolls under them for the same trip or days: perhaps the same money",
        }),
      }),
    ),
    amount: money,
    left: z
      .object({
        unmatched: z.number().int(),
        toCheck: z.number().int(),
        disputed: z.number().int(),
        credits: z.number().int().openapi({ description: "Money back with no toll to take it from yet" }),
      })
      .openapi({ description: "Tolls not booked, and why" }),
  })
  .openapi("TollBooked");
const UnderBody = z
  .object({
    chargeIds: z.array(idField).min(1).max(MAX_TOLLS).optional(),
    importId: idField.optional().openapi({ description: "All of a file not in an expense yet" }),
  })
  .strict()
  .refine((v) => (v.chargeIds === undefined) !== (v.importId === undefined), "give chargeIds or importId")
  .openapi("TollsUnderExpense");
const Under = z
  .object({ expenseId: z.string(), charges: z.number().int(), amount: money })
  .openapi("TollsUnder");
const MatchBody = z
  .object({ accountId: idField.optional(), from: day.optional(), to: day.optional() })
  .strict()
  .openapi("TollMatchRequest");
const Matched = z
  .object({ looked: z.number().int(), unmatched: z.number().int(), toCheck: z.number().int() })
  .openapi("TollMatched");

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const READ = [SCOPE.expensesRead] as const;
const READ_OWN = [SCOPE.expensesRead, SCOPE.expensesReadSelf] as const;
const WRITE = [SCOPE.expensesWrite] as const;
const route = <R extends Omit<Parameters<typeof createRoute>[0], "middleware" | "tags">>(
  r: R,
  scopes: readonly Scope[],
) =>
  classifyRoute(
    createRoute({ tags: ["tolls"], ...r, middleware: [requireScope(...(scopes as [Scope, ...Scope[]]))] }),
    {
      kind: "scoped",
      scopes: [...scopes],
    },
  );
const invalid = problemResponse("A field is invalid (validation), or a bad cursor (invalid-cursor)");
const missing = (what: string) => problemResponse(`No such ${what} (not-found)`);
const state = (what: string) => problemResponse(`${what} (toll-state), or idempotency-in-progress`);
const linked = {
  ...keyResponses,
  422: problemResponse("A record that does not exist (link-unavailable), or idempotency-mismatch"),
};
const Id = z.object({ id: z.string() });
const list = listParamsSchema;
const ok = <T extends z.ZodTypeAny>(schema: T, description: string) => ({
  description,
  content: json(schema),
});

const routes = {
  accounts: route(
    {
      method: "get",
      path: "/v1/tolls/accounts",
      operationId: "tolls.listAccounts",
      summary: "List toll accounts, with what each holds",
      responses: {
        200: ok(z.object({ items: z.array(Account) }), "All of them, by name, archived ones too"),
      },
    },
    READ,
  ),
  createAccount: route(
    {
      method: "post",
      path: "/v1/tolls/accounts",
      operationId: "tolls.createAccount",
      summary: "Add a toll account",
      description: IDEMPOTENT,
      request: { body: { content: json(AccountCreate), required: true } },
      responses: {
        201: ok(Account, "The new account"),
        400: invalid,
        409: problemResponse("Its name is taken (name-taken), or idempotency-in-progress"),
        ...keyResponses,
      },
    },
    WRITE,
  ),
  updateAccount: route(
    {
      method: "patch",
      path: "/v1/tolls/accounts/{id}",
      operationId: "tolls.updateAccount",
      summary: "Change or archive a toll account",
      description: IDEMPOTENT,
      request: { params: Id, body: { content: json(AccountPatch), required: true } },
      responses: {
        200: ok(Account, "The account as it is now"),
        400: invalid,
        404: missing("toll account"),
        409: problemResponse("Its name is taken (name-taken), or idempotency-in-progress"),
        ...keyResponses,
      },
    },
    WRITE,
  ),
  tags: route(
    {
      method: "get",
      path: "/v1/tolls/tags",
      operationId: "tolls.listTags",
      summary: "List transponders",
      request: {
        query: list.extend({
          accountId: idField.optional(),
          truckId: idField.optional().openapi({ description: "In this truck now" }),
          trailerId: idField.optional().openapi({ description: "On this trailer now" }),
        }),
      },
      responses: { 200: ok(pageSchema(Tag), "Tags, oldest first"), 400: invalid },
    },
    READ,
  ),
  createTag: route(
    {
      method: "post",
      path: "/v1/tolls/tags",
      operationId: "tolls.createTag",
      summary: "Add a transponder, and say what it is in",
      description: `Its tolls not in an expense yet are matched again. ${IDEMPOTENT}`,
      request: { body: { content: json(TagCreate), required: true } },
      responses: {
        201: ok(Tag, "The new tag"),
        400: invalid,
        404: missing("toll account"),
        409: problemResponse(
          "It is entered already (toll-tag-taken), its account is archived (toll-state), or idempotency-in-progress",
        ),
        ...linked,
      },
    },
    WRITE,
  ),
  updateTag: route(
    {
      method: "patch",
      path: "/v1/tolls/tags/{id}",
      operationId: "tolls.updateTag",
      summary: "Change a transponder, or move it to another vehicle",
      description:
        "To move it, send vehicles whole: the old one with an until, the new one from then. Its tolls not in an " +
        `expense yet are matched again. ${IDEMPOTENT}`,
      request: { params: Id, body: { content: json(TagPatch), required: true } },
      responses: {
        200: ok(Tag, "The tag as it is now"),
        400: invalid,
        404: missing("tag"),
        409: problemResponse("Another has this number (toll-tag-taken), or idempotency-in-progress"),
        ...linked,
      },
    },
    WRITE,
  ),
  deleteTag: route(
    {
      method: "delete",
      path: "/v1/tolls/tags/{id}",
      operationId: "tolls.deleteTag",
      summary: "Take out a transponder entered by mistake",
      description:
        "One no longer used is kept instead, with an until: its old tolls need it. Tolls it named that are not in an " +
        "expense yet are matched again without it.",
      request: { params: Id },
      responses: { 204: { description: "Gone" }, 404: missing("tag") },
    },
    WRITE,
  ),
  preview: route(
    {
      method: "post",
      path: "/v1/tolls/accounts/{id}/import-preview",
      operationId: "tolls.previewImport",
      summary: "Read a toll company's file without keeping it",
      request: { params: Id, body: { content: json(PreviewBody), required: true } },
      responses: { 200: ok(Preview, "What it holds"), 400: invalid, 404: missing("toll account") },
    },
    WRITE,
  ),
  importFile: route(
    {
      method: "post",
      path: "/v1/tolls/accounts/{id}/imports",
      operationId: "tolls.import",
      summary: "Take in a toll company's file or statement",
      description:
        "CSV as Bestpass, PrePass and the E-ZPass agencies export it, or any other once its columns are named. " +
        "Tolls already here are not added again, so files may overlap. Each new one gets its vehicle by tag, plate " +
        "or unit number, its driver and trip by the time, and is checked against the truck's positions. Payments " +
        `into the account are kept apart: they are no cost. Nothing is spent until the tolls are booked. ${IDEMPOTENT}`,
      request: { params: Id, body: { content: json(ImportCreate), required: true } },
      responses: {
        201: ok(Import, "What came in"),
        400: invalid,
        404: missing("toll account"),
        409: state("The account is archived"),
        ...linked,
      },
    },
    WRITE,
  ),
  imports: route(
    {
      method: "get",
      path: "/v1/tolls/imports",
      operationId: "tolls.listImports",
      summary: "List the files taken in, newest first",
      request: { query: list.extend({ accountId: idField.optional() }) },
      responses: { 200: ok(pageSchema(Import), "Files"), 400: invalid },
    },
    READ,
  ),
  undoImport: route(
    {
      method: "delete",
      path: "/v1/tolls/imports/{id}",
      operationId: "tolls.undoImport",
      summary: "Take a file back out",
      description: "With all it added. Not while an expense counts one of its tolls.",
      request: { params: Id },
      responses: {
        204: { description: "Gone" },
        404: missing("file"),
        409: problemResponse("An expense counts some of its tolls (toll-state)"),
      },
    },
    WRITE,
  ),
  payments: route(
    {
      method: "get",
      path: "/v1/tolls/accounts/{id}/payments",
      operationId: "tolls.listPayments",
      summary: "List what was paid into a toll account, latest entered first",
      request: { params: Id, query: list },
      responses: { 200: ok(pageSchema(Payment), "Payments"), 400: invalid, 404: missing("toll account") },
    },
    READ,
  ),
  addPayment: route(
    {
      method: "post",
      path: "/v1/tolls/accounts/{id}/payments",
      operationId: "tolls.addPayment",
      summary: "Enter a payment into a prepaid account",
      description: `From a replenishment notice. It is no expense: the tolls it pays for are. ${IDEMPOTENT}`,
      request: { params: Id, body: { content: json(PaymentCreate), required: true } },
      responses: {
        201: ok(Payment, "The payment"),
        400: invalid,
        404: missing("toll account"),
        409: state("It is entered already, or the account is archived"),
        ...keyResponses,
      },
    },
    WRITE,
  ),
  removePayment: route(
    {
      method: "delete",
      path: "/v1/tolls/payments/{id}",
      operationId: "tolls.removePayment",
      summary: "Take out a payment entered by mistake",
      request: { params: Id },
      responses: { 204: { description: "Gone" }, 404: missing("payment") },
    },
    WRITE,
  ),
  charges: route(
    {
      method: "get",
      path: "/v1/tolls/charges",
      operationId: "tolls.listCharges",
      summary: "List tolls plaza by plaza, latest day first",
      description:
        "expenseId lists what a toll expense is made of. With expenses:read:self, a driver's own: those in their " +
        "expenses, and those of a truck they drove that are in none yet.",
      request: { query: ChargeQuery },
      responses: { 200: ok(pageSchema(Charge), "Tolls"), 400: invalid },
    },
    READ_OWN,
  ),
  updateCharge: route(
    {
      method: "patch",
      path: "/v1/tolls/charges/{id}",
      operationId: "tolls.updateCharge",
      summary: "Say whose a toll is, or that it is right or disputed",
      description:
        "Naming another vehicle brings the driver and trip it had then, unless they are named too. A toll in an " +
        `expense keeps its vehicle, driver and trip. ${IDEMPOTENT}`,
      request: { params: Id, body: { content: json(ChargePatch), required: true } },
      responses: {
        200: ok(Charge, "The toll as it is now"),
        400: invalid,
        404: missing("toll"),
        409: state("An expense counts it"),
        ...linked,
      },
    },
    WRITE,
  ),
  match: route(
    {
      method: "post",
      path: "/v1/tolls/match",
      operationId: "tolls.match",
      summary: "Match the tolls not in an expense yet again",
      description:
        "After a plate, a roster or a trip was put right, or positions came in late. What a person said stays. " +
        IDEMPOTENT,
      request: { body: { content: json(MatchBody), required: false } },
      responses: {
        200: ok(Matched, "How they stand"),
        400: invalid,
        409: problemResponse("idempotency-in-progress"),
        ...keyResponses,
      },
    },
    WRITE,
  ),
  totals: route(
    {
      method: "get",
      path: "/v1/tolls/totals",
      operationId: "tolls.totals",
      summary: "Total tolls over some days by plaza, truck, trip and more",
      description: "By the day of the toll, booked or not. At most 400 days.",
      request: { query: TotalsQuery },
      responses: { 200: ok(Totals, "Totals"), 400: invalid },
    },
    READ,
  ),
  book: route(
    {
      method: "post",
      path: "/v1/tolls/book",
      operationId: "tolls.book",
      summary: "Make expenses of the tolls not in one yet",
      description:
        "One expense for each trip's tolls, or for a truck, driver and month where there was no trip, submitted for " +
        "review like any other (category toll, paid by the company, carried by an owner-operator or else the fleet). " +
        "Left out: tolls with no vehicle, those to check until someone says ok, and disputed ones. Stops with 409 " +
        "toll-state, naming expenseIds, when a toll expense with nothing under it may be the same money: put the " +
        `tolls under that one instead (PUT /v1/tolls/expenses/{id}), or say evenIfEntered. Give expectedAmount from a dry run to stop when the tolls come to another amount by now. ${IDEMPOTENT}`,
      request: { body: { content: json(BookBody), required: true } },
      responses: {
        200: ok(BookedView, "The expenses, and what was left"),
        400: invalid,
        409: state("They may be entered already, or come to another amount than expectedAmount"),
        ...keyResponses,
      },
    },
    WRITE,
  ),
  under: route(
    {
      method: "put",
      path: "/v1/tolls/expenses/{id}",
      operationId: "tolls.putUnderExpense",
      summary: "Break down a toll expense that was there already",
      description:
        "For a sum entered before, or a carrier's deduction: the tolls must come to its amount. Nothing about the " +
        `expense, its review or anyone's pay changes. ${IDEMPOTENT}`,
      request: { params: Id, body: { content: json(UnderBody), required: true } },
      responses: {
        200: ok(Under, "What is under it now"),
        400: invalid,
        404: missing("expense"),
        409: state("They come to another amount, it has tolls already, or it is no live toll expense"),
        ...linked,
      },
    },
    WRITE,
  ),
  takeOff: route(
    {
      method: "delete",
      path: "/v1/tolls/expenses/{id}",
      operationId: "tolls.takeOffExpense",
      summary: "Take the tolls off an expense they were put under",
      description: "Not off one made from its tolls: delete or void that one.",
      request: { params: Id },
      responses: {
        204: { description: "Taken off" },
        404: missing("expense with tolls under it"),
        409: problemResponse("It was made from its tolls (toll-state)"),
      },
    },
    WRITE,
  ),
};

const chargeCursor = z.object({ id: z.string().regex(UUID_RE), on: z.iso.date() });
function placeOf(cursor: string | undefined) {
  if (!cursor) return undefined;
  const parsed = chargeCursor.safeParse(decodeCursor(cursor));
  if (!parsed.success) {
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  }
  return parsed.data;
}
const invalidField = (path: string, message: string) =>
  new Problem(400, "validation", "Validation Failed", message, { errors: [{ path, message }] });

export function mountTollRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const { db } = deps;
  const run = async <T>(
    c: Context<PrincipalEnv>,
    status: 200 | 201,
    fn: (tx: Tx, current: SignedIn) => Promise<T>,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.expensesWrite);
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
  const drop = async (c: Context<PrincipalEnv>, fn: (tx: Tx, current: SignedIn) => Promise<unknown>) => {
    const authority = authorityFor(deps, c, caller(c), SCOPE.expensesWrite);
    await db.transaction(async (tx) => {
      const current = await authority.current(tx);
      if (!(await fn(tx, current))) throw notFound("Not found");
    }, authority.config);
  };
  const found = <T>(row: T | undefined, what: string): T => {
    if (row === undefined) throw notFound(`${what} not found`);
    return row;
  };
  const theId = (c: { req: { valid: (k: "param") => { id: string } } }, what: string) => {
    const id = idOf(c.req.valid("param").id);
    if (!id) throw notFound(`${what} not found`);
    return id;
  };
  const mayAttach = (current: SignedIn) => async (tx: Tx, documentId: string) => {
    const doc = await findDocument(tx, documentId);
    return doc !== undefined && (await canReadDocument(tx, current, doc));
  };

  // The file as lines, whichever way it was given.
  const fileOf = async (
    accountId: string,
    input: z.infer<typeof PreviewBody>,
  ): Promise<{ file: TollFile; format: TollCsvFormat | undefined }> => {
    const account = found(await findAccount(db, accountId), "Toll account");
    const zone = account.timezone ?? (await fleetZone(db));
    let file: TollFile;
    if (input.csv === undefined) {
      const charges = (input.lines ?? []).map(
        ({ amount, occurredOn, occurredAt, enteredAt, ...l }): TollLine => ({
          kind: l.kind,
          cents: Math.round(amount * 100),
          occurredOn: occurredOn ?? localDay(occurredAt as Date, zone),
          occurredAt: occurredAt ?? null,
          moment: occurredAt ? exactly(occurredAt, zone) : undefined,
          enteredAt: enteredAt ?? null,
          postedOn: l.postedOn ?? null,
          agency: l.agency ?? null,
          entryPlaza: l.entryPlaza ?? null,
          exitPlaza: l.exitPlaza ?? null,
          lane: l.lane ?? null,
          vehicleClass: l.vehicleClass ?? null,
          tagNumber: l.tagNumber ?? null,
          plate: l.plate ?? null,
          plateState: l.plateState?.toUpperCase() ?? null,
          unitNumber: l.unitNumber ?? null,
          reference: l.reference ?? null,
          lat: l.lat ?? null,
          lng: l.lng ?? null,
        }),
      );
      file = { charges, payments: [] };
    } else {
      try {
        file = readTolls(input.csv, zone, {
          negative: account.csvFormat?.negative,
          ...(input.format ?? account.csvFormat),
        });
      } catch (err) {
        if (err instanceof TollCsvError) throw invalidField("csv", err.message);
        throw err;
      }
    }
    // A day ahead is a clock ahead; more is a file read with the wrong dates.
    const latest = file.charges.reduce((d, l) => (l.occurredOn > d ? l.occurredOn : d), "");
    const tomorrow = await fleetToday(db, new Date(Date.now() + 86_400_000));
    if (latest > tomorrow) {
      throw invalidField(
        input.csv === undefined ? "lines" : "csv",
        `A toll is dated ${latest}, which is ahead`,
      );
    }
    return { file, format: input.csv === undefined ? undefined : (input.format ?? account.csvFormat ?? {}) };
  };

  app.openapi(routes.accounts, async (c) =>
    c.json({ items: (await listAccounts(db)).map(presentTollAccount) }, 200),
  );
  app.openapi(routes.createAccount, async (c) => {
    const input = c.req.valid("json");
    const body = await run(c, 201, async (tx, current) =>
      presentTollAccount(found(await createAccount(tx, current, input), "Toll account")),
    );
    return c.json(body, 201);
  });
  app.openapi(routes.updateAccount, async (c) => {
    const id = theId(c, "Toll account");
    const input = c.req.valid("json");
    const body = await run(c, 200, async (tx, current) =>
      presentTollAccount(found(await updateAccount(tx, current, id, input), "Toll account")),
    );
    return c.json(body, 200);
  });

  app.openapi(routes.tags, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listTags(db, { ...q, after: cursor ? decodeIdCursor(cursor).id : undefined });
    const { items, ...more } = page(rows, q.limit, (r) => ({ id: r.id }));
    return c.json({ items: items.map(presentTollTag), ...more }, 200);
  });
  app.openapi(routes.createTag, async (c) => {
    const { accountId, vehicles: spans, ...input } = c.req.valid("json");
    const body = await run(c, 201, async (tx, current) =>
      presentTollTag(
        found(
          await createTag(tx, current, accountId, { ...input, spans: spans as SpanInput[] | undefined }),
          "Toll account",
        ),
      ),
    );
    return c.json(body, 201);
  });
  app.openapi(routes.updateTag, async (c) => {
    const id = theId(c, "Tag");
    const { vehicles: spans, ...input } = c.req.valid("json");
    const body = await run(c, 200, async (tx, current) =>
      presentTollTag(
        found(await updateTag(tx, current, id, { ...input, spans: spans as SpanInput[] | undefined }), "Tag"),
      ),
    );
    return c.json(body, 200);
  });
  app.openapi(routes.deleteTag, async (c) => {
    const id = theId(c, "Tag");
    await drop(c, (tx, current) => deleteTag(tx, current, id));
    return c.body(null, 204);
  });

  app.openapi(routes.preview, async (c) => {
    const id = theId(c, "Toll account");
    const { file } = await fileOf(id, c.req.valid("json"));
    const sorted = await sortTolls(db, id, file);
    const days = file.charges.map((l) => l.occurredOn).sort();
    return c.json(
      {
        ...sorted.counts,
        total: sorted.total / 100,
        from: days[0] ?? null,
        to: days.at(-1) ?? null,
        lines: file.charges.slice(0, 50).map((l) => ({
          kind: l.kind,
          amount: l.cents / 100,
          occurredOn: l.occurredOn,
          occurredAt: l.occurredAt?.toISOString() ?? null,
          agency: l.agency,
          entryPlaza: l.entryPlaza,
          exitPlaza: l.exitPlaza,
          tagNumber: l.tagNumber,
          plate: l.plate,
          unitNumber: l.unitNumber,
        })),
      },
      200,
    );
  });
  app.openapi(routes.importFile, async (c) => {
    const id = theId(c, "Toll account");
    const { csv, lines, format: given, ...input } = c.req.valid("json");
    const { file, format } = await fileOf(id, { csv, lines, format: given });
    const body = await run(c, 201, async (tx, current) =>
      presentTollImport(
        found(
          await importTolls(tx, current, id, file, { ...input, format }, mayAttach(current)),
          "Toll account",
        ),
      ),
    );
    return c.json(body, 201);
  });
  app.openapi(routes.imports, async (c) => {
    const { cursor, ...q } = c.req.valid("query");
    const rows = await listImports(db, { ...q, before: cursor ? decodeIdCursor(cursor).id : undefined });
    const { items, ...more } = page(rows, q.limit, (r) => ({ id: r.id }));
    return c.json({ items: items.map(presentTollImport), ...more }, 200);
  });
  app.openapi(routes.undoImport, async (c) => {
    const id = theId(c, "File");
    await drop(c, (tx, current) => undoImport(tx, current, id));
    return c.body(null, 204);
  });

  app.openapi(routes.payments, async (c) => {
    const id = theId(c, "Toll account");
    const { cursor, ...q } = c.req.valid("query");
    found(await findAccount(db, id), "Toll account");
    const rows = await listPayments(db, id, { ...q, before: cursor ? decodeIdCursor(cursor).id : undefined });
    const { items, ...more } = page(rows, q.limit, (r) => ({ id: r.id }));
    return c.json({ items: items.map(presentTollPayment), ...more }, 200);
  });
  app.openapi(routes.addPayment, async (c) => {
    const id = theId(c, "Toll account");
    const input = c.req.valid("json");
    const body = await run(c, 201, async (tx, current) =>
      presentTollPayment(found(await addPayment(tx, current, id, input), "Toll account")),
    );
    return c.json(body, 201);
  });
  app.openapi(routes.removePayment, async (c) => {
    const id = theId(c, "Payment");
    await drop(c, (tx, current) => removePayment(tx, current, id));
    return c.body(null, 204);
  });

  app.openapi(routes.charges, async (c) => {
    const p = caller(c);
    const { cursor, ...q } = c.req.valid("query");
    const own = expenseListFilter(p);
    // What the office thinks of a toll isn't a driver's to search by.
    if (own !== undefined && (q.flag || (q.status && q.status !== "open" && q.status !== "booked"))) {
      throw invalidField(q.flag ? "flag" : "status", "needs expenses:read");
    }
    const rows = await listCharges(db, { ...q, ownDriverId: own, after: placeOf(cursor) });
    const { items, ...more } = page(rows, q.limit, (r) => ({ id: r.id, on: r.occurredOn }));
    return c.json({ items: items.map((r) => presentTollCharge(p, r)), ...more }, 200);
  });
  app.openapi(routes.updateCharge, async (c) => {
    const id = theId(c, "Toll");
    const input = c.req.valid("json");
    const body = await run(c, 200, async (tx, current) =>
      presentTollCharge(current, found(await updateCharge(tx, current, id, input), "Toll")),
    );
    return c.json(body, 200);
  });
  app.openapi(routes.match, async (c) => {
    const input = c.req.valid("json") ?? {};
    return c.json(await run(c, 200, (tx) => matchAgain(tx, input)), 200);
  });

  app.openapi(routes.totals, async (c) => {
    const { groupBy, ...q } = c.req.valid("query");
    if (q.to < q.from) throw invalidField("to", "is before from");
    if (Date.parse(q.to) - Date.parse(q.from) > 400 * 86_400_000) {
      throw invalidField("to", "at most 400 days after from");
    }
    const { groups, more, sum } = await tollTotals(db, { ...q, groupBy });
    const shown = (t: typeof sum) => ({
      crossings: t.crossings,
      tolls: t.tolls / 100,
      fees: t.fees / 100,
      disputed: t.disputed / 100,
    });
    return c.json(
      {
        from: q.from,
        to: q.to,
        groupBy,
        ...shown(sum),
        groups: groups.map((g) => ({
          key: g.key,
          agency: g.agency,
          entryPlaza: g.entryPlaza,
          exitPlaza: g.exitPlaza,
          ...shown(g),
        })),
        more,
      },
      200,
    );
  });

  app.openapi(routes.book, async (c) => {
    const { dryRun, evenIfEntered, expectedAmount, ...q } = c.req.valid("json");
    const body = await run(c, 200, async (tx, current) =>
      presentBooked(
        await bookTolls(tx, { actor: current, ownDriverId: null, mayAttach: mayAttach(current) }, q, {
          dryRun,
          evenIfEntered,
          expected: expectedAmount === undefined ? undefined : Math.round(expectedAmount * 100),
        }),
      ),
    );
    return c.json(body, 200);
  });
  app.openapi(routes.under, async (c) => {
    const id = theId(c, "Expense");
    const input = c.req.valid("json");
    const body = await run(c, 200, async (tx, current) => {
      const out = found(await attachTolls(tx, { actor: current }, id, input), "Expense");
      return { expenseId: id, charges: out.charges, amount: out.amount / 100 };
    });
    return c.json(body, 200);
  });
  app.openapi(routes.takeOff, async (c) => {
    const id = theId(c, "Expense");
    await drop(c, (tx, current) => detachTolls(tx, { actor: current }, id));
    return c.body(null, 204);
  });
}
