import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { truck } from "../db/schema/index.js";
import { contentDisposition } from "../documents/routes.js";
import { fleetZone } from "../fleet/common.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { iftaState, insufficientScope, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  outputAccess,
  presentCarrierCheck,
  presentDistance,
  presentFigures,
  presentFiling,
  presentIftaProfile,
  presentTripSheet,
  presentTruckDays,
} from "../policy/ifta.js";
import { requireTenantId, runInTenant } from "../tenancy/context.js";
import { MAX_QUEUED_RECOMPUTES, MAX_RECOMPUTE_DAYS, queuedRecomputes, queueIftaDistance } from "./job.js";
import { auditPackage, positionsCsv, returnCsv, returnPdf } from "./output.js";
import { recomputing } from "./pending.js";
import { listRates } from "./rates.js";
import {
  carrierCheck,
  changesSince,
  draftReturn,
  fileReturn,
  filings,
  type ReturnFigures,
  updateFiling,
} from "./returns.js";
import {
  badInput,
  createSheet,
  daysFrom,
  distanceFor,
  findProfile,
  findSheet,
  listSheets,
  noSuchSheet,
  parseQuarter,
  putProfile,
  type Quarter,
  quarterDays,
  type SheetLine,
  truckDays,
  updateSheet,
} from "./store.js";

// IFTA over HTTP (decisions IF1-IF13): the profile, miles per jurisdiction,
// GPS days, trip sheets, rates, the quarterly return, its filings and the
// carrier check.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const code = z
  .string()
  .regex(/^[A-Za-z]{2,3}$/, "a state, province or Mexican state code")
  .transform((v) => v.toUpperCase());
const miles = z.number().min(0).max(100_000);

// ---- schemas ----

const Profile = z
  .object({
    id: z.string(),
    baseJurisdiction: z.string().openapi({ description: "The US state that issued the licence" }),
    licenseRecordId: z
      .string()
      .nullable()
      .openapi({ description: "The ifta_license compliance record; its number is the licence number" }),
    licenseNumber: z.string().nullable(),
    licenseExpiresOn: z.string().nullable(),
    notes: z.string().nullable(),
    createdBy: z.string(),
    updatedBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("IftaProfile");

const ProfileBody = z
  .object({
    baseJurisdiction: code.openapi({ description: "A US state in IFTA", example: "TN" }),
    licenseRecordId: idField.nullable().optional(),
    notes: multiLine(5000).nullable().optional(),
  })
  .strict();

const Line = z.object({
  jurisdiction: z.string(),
  miles: z.number(),
  exemptMiles: z.number().openapi({ description: "Of miles, those the jurisdiction does not tax" }),
  exemptReason: z.string().nullable(),
});

const LineIn = z
  .object({
    jurisdiction: code,
    miles,
    exemptMiles: miles.default(0),
    exemptReason: optionalLine(500).optional(),
  })
  .strict();

const Sheet = z
  .object({
    id: z.string(),
    truckId: z.string(),
    unitNumber: z.string(),
    driverId: z.string().nullable(),
    startOn: z.string(),
    endOn: z.string(),
    origin: z.string().nullable(),
    destination: z.string().nullable(),
    route: z.string().nullable().openapi({ description: "Highways travelled" }),
    odometerStart: z.number().nullable(),
    odometerEnd: z.number().nullable(),
    odometerMiles: z.number().nullable().openapi({ description: "odometerEnd less odometerStart" }),
    miles: z.number().openapi({ description: "The lines' miles added up" }),
    exemptMiles: z.number(),
    lines: z.array(Line),
    notes: z.string().nullable(),
    archived: z.boolean(),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("IftaTripSheet");

const sheetFields = {
  driverId: idField.nullable().optional(),
  startOn: day("The first day"),
  endOn: day("The last day; in the same quarter as startOn"),
  origin: optionalLine(200).optional(),
  destination: optionalLine(200).optional(),
  route: optionalLine(1000).optional(),
  odometerStart: z.number().min(0).max(10_000_000).nullable().optional(),
  odometerEnd: z.number().min(0).max(10_000_000).nullable().optional(),
  notes: multiLine(5000).nullable().optional(),
  lines: z.array(LineIn).min(1).max(70),
  archived: z.boolean().optional(),
};
const SheetCreate = z
  .object({ truckId: idField, ...sheetFields })
  .strict()
  .openapi("IftaTripSheetCreate");
const SheetPatch = z
  .object({
    ...sheetFields,
    startOn: sheetFields.startOn.optional(),
    endOn: sheetFields.endOn.optional(),
    lines: sheetFields.lines.optional(),
  })
  .strict()
  .openapi("IftaTripSheetPatch");

const SheetQuery = listParamsSchema.extend({
  truckId: idField.optional(),
  from: day("Sheets ending on or after").optional(),
  to: day("Sheets starting on or before").optional(),
  archived: z.enum(["false", "true", "any"]).default("false"),
});

const Range = z.object({ from: day("From"), to: day("To, inclusive") });
const DistanceQuery = Range.extend({ truckId: idField.optional() });

const JurisdictionMiles_ = z
  .object({
    truckId: z.string(),
    unitNumber: z.string(),
    jurisdiction: z.string(),
    member: z
      .boolean()
      .openapi({ description: "An IFTA member (taxed); miles elsewhere count only toward MPG" }),
    miles: z.number(),
    exemptMiles: z.number(),
    taxableMiles: z.number(),
    estimatedMiles: z.number().openapi({
      description:
        "Of miles, across a GPS gap: the split between jurisdictions (and without odometer readings the total) is a straight-line guess",
    }),
    gpsMiles: z.number(),
    tripSheetMiles: z.number(),
    coverage: z.enum(["own", "carrier", "none"]).openapi({
      description: "The truck's iftaCoverage now: only own trucks' miles go on the fleet's return",
    }),
  })
  .openapi("IftaJurisdictionMiles");

const Crossing = z.object({
  at: z.string().datetime().nullable().openapi({ description: "Shown with positions:read" }),
  from: z.string(),
  to: z.string(),
  odometer: z.number().nullable(),
  estimated: z.boolean().openapi({ description: "Placed across a GPS gap" }),
  lat: z.number().nullable().openapi({ description: "Shown with positions:read" }),
  lng: z.number().nullable(),
});

const TruckDay_ = z
  .object({
    day: z.string(),
    source: z
      .enum(["gps", "trip_sheet"])
      .openapi({ description: "trip_sheet: a trip sheet replaces this day" }),
    tripSheetId: z.string().nullable(),
    fixes: z.number().int(),
    gaps: z
      .number()
      .int()
      .openapi({ description: "Stretches of more than 10 minutes with no fix that moved" }),
    jumps: z.number().int().openapi({
      description:
        "Times the track jumped faster than a truck goes (two fixes agreeing on a far place) and restarted there; the jump counts no miles",
    }),
    miles: z.number(),
    estimatedMiles: z.number().openapi({
      description:
        "Of miles, across gaps: the split between jurisdictions, and without odometer readings the total, is a straight-line guess",
    }),
    odometerMiles: z.number().openapi({ description: "Of miles, taken from odometer readings" }),
    odometerStart: z.number().nullable(),
    odometerEnd: z.number().nullable(),
    firstFixAt: z.string().datetime().nullable().openapi({ description: "Shown with positions:read" }),
    lastFixAt: z.string().datetime().nullable().openapi({ description: "Shown with positions:read" }),
    jurisdictions: z.array(
      z.object({ jurisdiction: z.string(), miles: z.number(), estimatedMiles: z.number() }),
    ),
    crossings: z.array(Crossing),
  })
  .openapi("IftaTruckDay");

const Id = z.object({ id: z.string() });

// ---- routes ----

const R = SCOPE.iftaRead;
const W = SCOPE.iftaWrite;
const scoped = (scope: Scope) => ({ kind: "scoped", scopes: [scope] }) as const;
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["ifta"], ...r, middleware: [requireScope(scope)] }), scoped(scope));
const rangeProblem = problemResponse(`A bad date or a range over ${MAX_RECOMPUTE_DAYS} days (validation)`);

const profileGet = route(
  {
    method: "get",
    path: "/v1/ifta/profile",
    operationId: "ifta.profile.get",
    summary: "The fleet's IFTA set-up",
    responses: {
      200: { description: "The profile", content: json(Profile) },
      404: problemResponse("IFTA is not set up (not-found)"),
    },
  },
  R,
);
const profilePut = route(
  {
    method: "put",
    path: "/v1/ifta/profile",
    operationId: "ifta.profile.put",
    summary: "Set up IFTA, or change the set-up",
    description:
      "Turns IFTA on for the fleet: miles per jurisdiction are worked out hourly from positions, and the positions " +
      "of trucks reported in the fleet's own return (iftaCoverage own) are kept for the IFTA record period whatever " +
      `POSITION_RETENTION_DAYS says. ${IDEMPOTENT}`,
    request: { body: { content: json(ProfileBody), required: true } },
    responses: {
      200: { description: "The profile", content: json(Profile) },
      400: problemResponse("validation"),
      409: problemResponse("ifta-state, or idempotency-in-progress"),
      ...keyResponses,
      422: problemResponse("No such IFTA licence record (link-unavailable)"),
    },
  },
  W,
);
const distanceGet = route(
  {
    method: "get",
    path: "/v1/ifta/distance",
    operationId: "ifta.distance",
    summary: "Miles per truck and jurisdiction",
    description:
      "GPS days in the range, except days a live trip sheet replaces, plus the live trip sheets that end in the range. " +
      "Miles are worked out hourly; a recompute redoes a range at once.",
    request: { query: DistanceQuery },
    responses: {
      200: { description: "Miles", content: json(z.object({ items: z.array(JurisdictionMiles_) })) },
      400: rangeProblem,
    },
  },
  R,
);
const daysGet = route(
  {
    method: "get",
    path: "/v1/ifta/trucks/{id}/days",
    operationId: "ifta.truckDays",
    summary: "A truck's GPS days: miles per jurisdiction, gaps and border crossings",
    request: { params: Id, query: Range },
    responses: {
      200: { description: "Days with positions", content: json(z.object({ items: z.array(TruckDay_) })) },
      400: rangeProblem,
    },
  },
  R,
);
const recompute = route(
  {
    method: "post",
    path: "/v1/ifta/distance/recompute",
    operationId: "ifta.recomputeDistance",
    summary: "Work out GPS days again for a range",
    description:
      "Queues the ifta.distance job for the range (and one truck, if named): after positions were imported late, " +
      `or the fleet's time zone changed. ${IDEMPOTENT}`,
    request: { body: { content: json(DistanceQuery.strict()), required: true } },
    responses: {
      202: { description: "Queued", content: json(z.object({ from: z.string(), to: z.string() })) },
      400: rangeProblem,
      404: problemResponse("IFTA is not set up (not-found)"),
      409: problemResponse(
        `idempotency-in-progress, or ${MAX_QUEUED_RECOMPUTES} recomputes already waiting (ifta-state)`,
      ),
      ...keyResponses,
    },
  },
  W,
);
const sheetList = route(
  {
    method: "get",
    path: "/v1/ifta/trip-sheets",
    operationId: "ifta.tripSheets.list",
    summary: "List trip sheets",
    request: { query: SheetQuery },
    responses: {
      200: {
        description: "Trip sheets",
        content: json(z.object({ items: z.array(Sheet), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  R,
);
const sheetGet = route(
  {
    method: "get",
    path: "/v1/ifta/trip-sheets/{id}",
    operationId: "ifta.tripSheets.get",
    summary: "Read a trip sheet",
    request: { params: Id },
    responses: { 200: { description: "The sheet", content: json(Sheet) }, 404: problemResponse("not-found") },
  },
  R,
);
const sheetCreate = route(
  {
    method: "post",
    path: "/v1/ifta/trip-sheets",
    operationId: "ifta.tripSheets.create",
    summary: "Record a trip sheet",
    description:
      "A distance record kept by hand: for the days it covers it replaces the truck's GPS days. It lies in one " +
      "quarter, names each jurisdiction once, and gives a reason for exempt miles. Two live sheets of one truck " +
      `never share a day (409 ifta-state). ${IDEMPOTENT}`,
    request: { body: { content: json(SheetCreate), required: true } },
    responses: {
      201: { description: "The sheet", content: json(Sheet) },
      400: problemResponse("validation"),
      409: problemResponse("ifta-state, or idempotency-in-progress"),
      ...keyResponses,
      422: problemResponse("No such truck or driver, or the truck is archived (link-unavailable)"),
    },
  },
  W,
);
const sheetPatch = route(
  {
    method: "patch",
    path: "/v1/ifta/trip-sheets/{id}",
    operationId: "ifta.tripSheets.update",
    summary: "Change a trip sheet",
    description: `Only the fields given change; lines replace the list. archived true takes it out of the miles. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(SheetPatch), required: true } },
    responses: {
      200: { description: "The sheet", content: json(Sheet) },
      400: problemResponse("validation"),
      404: problemResponse("not-found"),
      409: problemResponse("ifta-state, or idempotency-in-progress"),
      ...keyResponses,
      422: problemResponse("No such driver (link-unavailable)"),
    },
  },
  W,
);

// ---- the return (IF8-IF13) ----

const QuarterParam = z.object({
  quarter: z.string().openapi({ param: { name: "quarter", in: "path" }, example: "2026-Q4" }),
});
const Warning_ = z.object({
  code: z.string().openapi({
    description:
      "missing_rate, fuel_without_jurisdiction, fuel_unknown_jurisdiction, fuel_without_quantity, fuel_without_truck, " +
      "fuel_where_truck_was_not, fuel_without_miles, miles_without_fuel, estimated_miles, jumps, not_qualified",
  }),
  message: z.string(),
  truckId: z.string().optional(),
  expenseId: z.string().optional(),
  jurisdiction: z.string().optional(),
  fuelType: z.enum(["diesel", "gasoline"]).optional(),
});
const Line_ = z.object({
  jurisdiction: z.string(),
  fuelType: z.enum(["diesel", "gasoline"]),
  member: z.boolean(),
  totalMiles: z.number().int(),
  taxableMiles: z.number().int(),
  estimatedMiles: z.number().int(),
  taxableGallons: z.number().int(),
  taxPaidGallons: z.number().int(),
  netTaxableGallons: z.number().int().openapi({ description: "Negative: a credit" }),
  rate: z.number().nullable().openapi({ description: "US dollars per gallon; null: no rate held" }),
  surchargeRate: z.number().nullable(),
  tax: z.number(),
  surcharge: z.number(),
  due: z.number(),
});
const Figures = z
  .object({
    quarter: z.string(),
    from: z.string(),
    to: z.string(),
    dueOn: z.string(),
    baseJurisdiction: z.string().nullable(),
    trucks: z.array(z.object({ truckId: z.string(), unitNumber: z.string() })).openapi({
      description:
        "Trucks with miles or fuel in the quarter. In a filing, each unit number is as filed; one filed before unit numbers were kept shows today's (the id, if the truck was deleted)",
    }),
    fuel: z.array(
      z.object({
        fuelType: z.enum(["diesel", "gasoline"]),
        trucks: z.number().int(),
        totalMiles: z.number().int(),
        taxableMiles: z.number().int(),
        gallons: z.number().int(),
        mpg: z.number().nullable(),
      }),
    ),
    lines: z.array(Line_),
    totalMiles: z.number().int(),
    taxableMiles: z.number().int(),
    gallons: z.number().int(),
    tax: z.number(),
    surcharge: z.number(),
    totalDue: z.number().openapi({ description: "Negative: a refund or credit" }),
    warnings: z.array(Warning_),
  })
  .openapi("IftaReturnFigures");
const Filing = z
  .object({
    id: z.string(),
    quarter: z.string(),
    version: z.number().int().openapi({ description: "1: the original; later versions are amendments" }),
    filedOn: z.string(),
    confirmation: z.string().nullable(),
    amountPaid: z.number().nullable(),
    notes: z.string().nullable(),
    keepUntil: z.string().openapi({ description: "Its records are kept until this day (IF14)" }),
    filedBy: z.string().nullable(),
    createdAt: z.string().datetime(),
    figures: Figures,
  })
  .openapi("IftaFiling");
const Change_ = z.object({
  jurisdiction: z.string(),
  fuelType: z.enum(["diesel", "gasoline"]),
  totalMiles: z.number().int(),
  taxableMiles: z.number().int(),
  taxPaidGallons: z.number().int(),
  due: z.number(),
});
const ReturnOut = z
  .object({
    quarter: z.string(),
    status: z.enum(["draft", "filed", "changed_since_filed"]),
    draft: Figures.openapi({ description: "Worked out now from miles, fuel and rates" }),
    filed: Filing.nullable().openapi({ description: "The latest filing, if any" }),
    changedSinceFiled: z
      .object({ lines: z.array(Change_), totalDue: z.number() })
      .nullable()
      .openapi({
        description: "The draft less the latest filing, line by line: what an amendment would change",
      }),
    versions: z.array(z.object({ version: z.number().int(), filedOn: z.string() })),
    recomputing: z.boolean().openapi({
      description:
        "Some of the quarter's miles are waiting to be worked out again, so the draft may still move; a filing is refused meanwhile",
    }),
  })
  .openapi("IftaReturn");
const filingNotes = {
  confirmation: optionalLine(200).optional(),
  amountPaid: z.number().min(-10_000_000).max(10_000_000).nullable().optional(),
  notes: multiLine(2000).nullable().optional(),
};
const FilingInput = z.object({ filedOn: day("The day the return was filed"), ...filingNotes }).strict();
const FilingPatch = z.object(filingNotes).strict().openapi("IftaFilingPatch");
const Rate_ = z.object({
  quarter: z.string(),
  jurisdiction: z.string(),
  fuelType: z.enum(["diesel", "gasoline"]),
  rate: z.number(),
  surcharge: z.number(),
  updatedAt: z.string().datetime(),
});
const CarrierCheck_ = z.object({
  truckId: z.string(),
  unitNumber: z.string(),
  expected: z.number().openapi({ description: "Fuel tax the truck's own miles and fuel come to" }),
  charged: z.number().openapi({ description: "fuel_tax expenses on the truck in the quarter" }),
  difference: z.number().openapi({ description: "charged - expected: positive, the carrier charged more" }),
  charges: z
    .array(
      z.object({ id: z.string(), incurredOn: z.string(), amount: z.number(), vendor: z.string().nullable() }),
    )
    .openapi({ description: "Shown with expenses:read" }),
  figures: Figures,
});

const quarterProblem = problemResponse("A quarter that is not YYYY-Qn (validation)");
const ratesGet = route(
  {
    method: "get",
    path: "/v1/ifta/rates",
    operationId: "ifta.rates.list",
    summary: "The instance's IFTA tax rates for a quarter",
    description: "Loaded by the operator with `olliefms ifta rates import`; the same for every tenant.",
    request: { query: z.object({ quarter: z.string().openapi({ example: "2026-Q4" }) }) },
    responses: {
      200: { description: "Rates", content: json(z.object({ items: z.array(Rate_) })) },
      400: quarterProblem,
    },
  },
  R,
);
const returnGet = route(
  {
    method: "get",
    path: "/v1/ifta/returns/{quarter}",
    operationId: "ifta.returns.get",
    summary: "A quarter's return: the live draft, the latest filing and what changed since",
    request: { params: QuarterParam },
    responses: { 200: { description: "The return", content: json(ReturnOut) }, 400: quarterProblem },
  },
  R,
);
const filingPost = route(
  {
    method: "post",
    path: "/v1/ifta/returns/{quarter}/filings",
    operationId: "ifta.returns.file",
    summary: "Record that the quarter's return was filed",
    description:
      "Freezes the live draft as the next version: the first filing is the original return, each later one an " +
      `amendment. ${IDEMPOTENT}`,
    request: { params: QuarterParam, body: { content: json(FilingInput), required: true } },
    responses: {
      201: { description: "Filed", content: json(Filing) },
      400: problemResponse("validation"),
      409: problemResponse("IFTA is not set up (ifta-state), or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);
const FilingParams = QuarterParam.extend({
  version: z.coerce
    .number()
    .int()
    .min(1)
    .max(2_147_483_647)
    .openapi({ param: { name: "version", in: "path" } }),
});
const filingGet = route(
  {
    method: "get",
    path: "/v1/ifta/returns/{quarter}/filings/{version}",
    operationId: "ifta.returns.filing",
    summary: "One filed version of a quarter's return, as filed",
    request: { params: FilingParams },
    responses: {
      200: { description: "The filing", content: json(Filing) },
      400: quarterProblem,
      404: problemResponse("not-found"),
    },
  },
  R,
);
const filingPatch = route(
  {
    method: "patch",
    path: "/v1/ifta/returns/{quarter}/filings/{version}",
    operationId: "ifta.returns.updateFiling",
    summary: "Correct a filing's confirmation number, amount paid or notes",
    description:
      "Only the fields given change; null clears one. The figures and the day filed never change: record a different " +
      `return as the next filing. ${IDEMPOTENT}`,
    request: { params: FilingParams, body: { content: json(FilingPatch), required: true } },
    responses: {
      200: { description: "The filing", content: json(Filing) },
      400: problemResponse("validation"),
      404: problemResponse("not-found"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);
const carrierGet = route(
  {
    method: "get",
    path: "/v1/ifta/carrier-check/{quarter}",
    operationId: "ifta.carrierCheck",
    summary:
      "For trucks whose carrier files: the fuel tax their miles and fuel come to, against what was charged",
    request: { params: QuarterParam },
    responses: {
      200: {
        description: "One entry per carrier-reported truck",
        content: json(z.object({ items: z.array(CarrierCheck_) })),
      },
      400: quarterProblem,
    },
  },
  R,
);

const REPEATABLE = { isolationLevel: "repeatable read" } as const;

const VersionQuery = z.object({
  version: z.coerce
    .number()
    .int()
    .min(1)
    .optional()
    .openapi({ description: "A filed version; left out, the live draft" }),
});
const binary = (type: string, description: string) => ({
  description,
  content: { [type]: { schema: z.string().openapi({ format: "binary" }) } },
});
const fileResponse = (type: string, description: string) => ({
  200: binary(type, description),
  400: quarterProblem,
  404: problemResponse("No such filed version (not-found)"),
});
const csvGet = route(
  {
    method: "get",
    path: "/v1/ifta/returns/{quarter}/csv",
    operationId: "ifta.returns.csv",
    summary: "The return as CSV, laid out like the IFTA return",
    request: { params: QuarterParam, query: VersionQuery },
    responses: fileResponse("text/csv", "The return as CSV"),
  },
  R,
);
const pdfGet = route(
  {
    method: "get",
    path: "/v1/ifta/returns/{quarter}/pdf",
    operationId: "ifta.returns.pdf",
    summary: "The return as a PDF summary",
    request: { params: QuarterParam, query: VersionQuery },
    responses: fileResponse("application/pdf", "The return as PDF"),
  },
  R,
);
const auditGet = route(
  {
    method: "get",
    path: "/v1/ifta/returns/{quarter}/audit",
    operationId: "ifta.returns.audit",
    summary:
      "The audit package: a ZIP of the return, GPS days, crossings, trip sheets and fuel purchases as CSV",
    description:
      "Fuel purchases need expenses:read; crossing times and places need positions:read. Raw GPS readings are " +
      "per truck at /v1/ifta/trucks/{id}/positions.csv.",
    request: { params: QuarterParam, query: VersionQuery },
    responses: fileResponse("application/zip", "The audit package (ZIP of CSV files)"),
  },
  R,
);
const positionsCsvGet = route(
  {
    method: "get",
    path: "/v1/ifta/trucks/{id}/positions.csv",
    operationId: "ifta.truckPositionsCsv",
    summary:
      "A truck's raw GPS readings in a quarter as CSV (UTC time, latitude and longitude to 4 places, odometer)",
    description: "Needs positions:read as well as ifta:read.",
    request: { params: Id, query: z.object({ quarter: z.string().openapi({ example: "2026-Q4" }) }) },
    responses: {
      200: binary("text/csv", "The readings as CSV, streamed"),
      400: quarterProblem,
      403: problemResponse("No positions:read (insufficient_scope)"),
      404: problemResponse("not-found"),
    },
  },
  R,
);

function quarterParam(s: string): Quarter {
  const q = parseQuarter(s.toUpperCase());
  if (!q) throw badInput("quarter", "must be YYYY-Qn from 2000, for example 2026-Q4");
  return q;
}

function checkRange(from: string, to: string) {
  if (from > to) throw badInput("to", "must be on or after from");
  if (daysFrom(from, to).length > MAX_RECOMPUTE_DAYS) {
    throw badInput("to", `at most ${MAX_RECOMPUTE_DAYS} days`);
  }
}

const noProfile = () => notFound("IFTA is not set up; PUT /v1/ifta/profile first");

type Line = {
  jurisdiction: string;
  miles: number;
  exemptMiles: number;
  exemptReason?: string | null | undefined;
};
const linesOf = (lines: Line[] | undefined): SheetLine[] | undefined =>
  lines?.map((l) => ({
    jurisdiction: l.jurisdiction,
    miles: l.miles,
    exemptMiles: l.exemptMiles,
    exemptReason: l.exemptReason ?? null,
  }));

export function mountIftaRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async <T>(
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201 | 202,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    gone: () => Error,
  ): Promise<T> => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, W);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const out = await work(tx, current);
        if (out === undefined) throw gone();
        return { status, body: out };
      },
      authority.config,
      authority.current,
    );
    return body as T;
  };

  app.openapi(profileGet, async (c) => {
    const row = await findProfile(deps.db);
    if (!row) throw noProfile();
    return c.json(presentIftaProfile(caller(c), row) as z.infer<typeof Profile>, 200);
  });

  app.openapi(profilePut, async (c) => {
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PUT",
      200,
      async (tx, current) => presentIftaProfile(current, await putProfile(tx, current, input)),
      noProfile,
    );
    return c.json(body as z.infer<typeof Profile>, 200);
  });

  app.openapi(distanceGet, async (c) => {
    const q = c.req.valid("query");
    checkRange(q.from, q.to);
    const truckId = q.truckId === undefined ? undefined : idOf(q.truckId);
    const rows =
      truckId === null
        ? []
        : await deps.db.transaction((tx) =>
            distanceFor(tx, q.from, q.to, truckId === undefined ? undefined : [truckId]),
          );
    return c.json({ items: presentDistance(caller(c), rows) }, 200);
  });

  app.openapi(daysGet, async (c) => {
    const q = c.req.valid("query");
    checkRange(q.from, q.to);
    const id = idOf(c.req.valid("param").id);
    const days = id ? await deps.db.transaction((tx) => truckDays(tx, id, q.from, q.to)) : [];
    return c.json({ items: presentTruckDays(caller(c), days) }, 200);
  });

  app.openapi(recompute, async (c) => {
    const input = c.req.valid("json");
    checkRange(input.from, input.to);
    const body = await run(
      c,
      "POST",
      202,
      async (tx) => {
        if (!(await findProfile(tx))) return undefined;
        if ((await queuedRecomputes(tx)) >= MAX_QUEUED_RECOMPUTES)
          throw iftaState(
            `${MAX_QUEUED_RECOMPUTES} recomputes are already waiting; try again when they finish`,
          );
        await queueIftaDistance(tx, {
          from: input.from,
          to: input.to,
          ...(input.truckId ? { truckId: input.truckId } : {}),
        });
        return { from: input.from, to: input.to };
      },
      noProfile,
    );
    deps.jobs?.wake();
    return c.json(body, 202);
  });

  app.openapi(sheetList, async (c) => {
    const q = c.req.valid("query");
    const rows = await deps.db.transaction((tx) =>
      listSheets(tx, {
        limit: q.limit,
        ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
        truckId:
          q.truckId === undefined ? undefined : (idOf(q.truckId) ?? "00000000-0000-0000-0000-000000000000"),
        from: q.from,
        to: q.to,
        archived: q.archived === "any" ? undefined : q.archived === "true",
      }),
    );
    const { items, nextCursor } = page(rows, q.limit, (r) => ({ id: r.id }));
    const p = caller(c);
    return c.json(
      { items: items.map((r) => presentTripSheet(p, r) as z.infer<typeof Sheet>), nextCursor },
      200,
    );
  });

  app.openapi(sheetGet, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findSheet(deps.db, id) : undefined;
    if (!row) throw noSuchSheet();
    return c.json(presentTripSheet(caller(c), row) as z.infer<typeof Sheet>, 200);
  });

  app.openapi(sheetCreate, async (c) => {
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, current) =>
        presentTripSheet(
          current,
          await createSheet(tx, current, {
            ...input,
            truckId: input.truckId,
            lines: linesOf(input.lines) as SheetLine[],
          }),
        ),
      noSuchSheet,
    );
    return c.json(body as z.infer<typeof Sheet>, 201);
  });

  app.openapi(sheetPatch, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PATCH",
      200,
      async (tx, current) => {
        if (id === null) return undefined;
        const row = await updateSheet(tx, current, id, { ...input, lines: linesOf(input.lines) });
        return row ? presentTripSheet(current, row) : undefined;
      },
      noSuchSheet,
    );
    return c.json(body as z.infer<typeof Sheet>, 200);
  });

  app.openapi(ratesGet, async (c) => {
    const q = quarterParam(c.req.valid("query").quarter);
    const rows = await listRates(deps.db, `${q.year}-Q${q.quarter}`);
    return c.json({ items: rows.map((r) => ({ ...r, updatedAt: r.updatedAt.toISOString() })) }, 200);
  });

  app.openapi(returnGet, async (c) => {
    const q = quarterParam(c.req.valid("param").quarter);
    const out = await deps.db.transaction(async (tx) => {
      const draft = await draftReturn(tx, q);
      const all = await filings(tx, draft.quarter);
      const latest = all[0];
      const changed = latest ? changesSince(latest.figures, draft) : null;
      const moved = changed !== null && (changed.lines.length > 0 || changed.totalDue !== 0);
      return {
        quarter: draft.quarter,
        status: !latest ? ("draft" as const) : moved ? ("changed_since_filed" as const) : ("filed" as const),
        draft: presentFigures(caller(c), draft),
        filed: latest ? presentFiling(caller(c), latest) : null,
        changedSinceFiled: moved ? changed : null,
        versions: all.map((f) => ({ version: f.version, filedOn: f.filedOn })).reverse(),
        recomputing: await recomputing(tx, q),
      };
      // One snapshot: miles, fuel and filings read as of one moment.
    }, REPEATABLE);
    return c.json(out as z.infer<typeof ReturnOut>, 200);
  });

  app.openapi(filingPost, async (c) => {
    const q = quarterParam(c.req.valid("param").quarter);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "POST",
      201,
      async (tx, current) => presentFiling(current, await fileReturn(tx, current, q, input)),
      noProfile,
    );
    return c.json(body as z.infer<typeof Filing>, 201);
  });

  app.openapi(filingGet, async (c) => {
    const p = c.req.valid("param");
    const q = quarterParam(p.quarter);
    const all = await deps.db.transaction((tx) => filings(tx, `${q.year}-Q${q.quarter}`));
    const row = all.find((f) => f.version === p.version);
    if (!row) throw notFound("No such filing");
    return c.json(presentFiling(caller(c), row) as z.infer<typeof Filing>, 200);
  });

  app.openapi(filingPatch, async (c) => {
    const p = c.req.valid("param");
    const q = quarterParam(p.quarter);
    const input = c.req.valid("json");
    const body = await run(
      c,
      "PATCH",
      200,
      async (tx, current) => {
        const row = await updateFiling(tx, current, q, p.version, input);
        return row ? (presentFiling(current, row) ?? {}) : undefined;
      },
      () => notFound("No such filing"),
    );
    return c.json(body as z.infer<typeof Filing>, 200);
  });

  app.openapi(carrierGet, async (c) => {
    const q = quarterParam(c.req.valid("param").quarter);
    const rows = await deps.db.transaction((tx) => carrierCheck(tx, q), REPEATABLE);
    return c.json(
      { items: presentCarrierCheck(caller(c), rows) } as { items: z.infer<typeof CarrierCheck_>[] },
      200,
    );
  });

  // The figures an export prints: a filed version as filed, else the draft.
  const figuresFor = async (q: Quarter, version: number | undefined) =>
    deps.db.transaction(async (tx) => {
      if (version === undefined) return { figures: await draftReturn(tx, q), filing: null };
      const row = (await filings(tx, `${q.year}-Q${q.quarter}`)).find((f) => f.version === version);
      if (!row) throw notFound("No such filing");
      return { figures: row.figures, filing: row };
    }, REPEATABLE);
  // Exports are files to save, not pages to show.
  const attachment = (name: string) => contentDisposition(name).replace(/^inline/, "attachment");
  const download = (c: Context<PrincipalEnv>, bytes: Uint8Array, type: string, name: string) =>
    c.body(bytes as Uint8Array<ArrayBuffer>, 200, {
      "content-type": type,
      "content-length": String(bytes.byteLength),
      "content-disposition": attachment(name),
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  const nameOf = (quarter: string, version: number | undefined, ext: string) =>
    `IFTA-${quarter}${version === undefined ? "-draft" : `-v${version}`}.${ext}`;

  app.openapi(csvGet, async (c) => {
    const q = quarterParam(c.req.valid("param").quarter);
    const { version } = c.req.valid("query");
    const { figures } = await figuresFor(q, version);
    const text = returnCsv(presentFigures(caller(c), figures), version ?? null);
    return download(
      c,
      new TextEncoder().encode(text),
      "text/csv; charset=utf-8",
      nameOf(figures.quarter, version, "csv"),
    );
  });

  app.openapi(pdfGet, async (c) => {
    const q = quarterParam(c.req.valid("param").quarter);
    const { version } = c.req.valid("query");
    const { figures, filing } = await figuresFor(q, version);
    const pdf = await returnPdf(
      deps.db,
      presentFigures(caller(c), figures),
      filing ? { version: filing.version, filedOn: filing.filedOn, confirmation: filing.confirmation } : null,
      filing?.createdAt ?? new Date(),
    );
    return download(c, pdf, "application/pdf", nameOf(figures.quarter, version, "pdf"));
  });

  app.openapi(auditGet, async (c) => {
    const q = quarterParam(c.req.valid("param").quarter);
    const { version } = c.req.valid("query");
    const p = caller(c);
    const bytes = await deps.db.transaction(async (tx) => {
      let figures: ReturnFigures;
      let at = new Date();
      if (version === undefined) figures = await draftReturn(tx, q);
      else {
        const row = (await filings(tx, `${q.year}-Q${q.quarter}`)).find((f) => f.version === version);
        if (!row) throw notFound("No such filing");
        figures = row.figures;
        at = row.createdAt;
      }
      return auditPackage(tx, presentFigures(p, figures), version ?? null, outputAccess(p), at);
    }, REPEATABLE);
    return download(c, bytes, "application/zip", nameOf(`${q.year}-Q${q.quarter}`, version, "audit.zip"));
  });

  app.openapi(positionsCsvGet, async (c) => {
    const p = caller(c);
    if (!outputAccess(p).positions) throw insufficientScope(SCOPE.positionsRead, c.get("scopePrefix"));
    const q = quarterParam(c.req.valid("query").quarter);
    const id = idOf(c.req.valid("param").id);
    if (id === null) throw notFound("Truck not found");
    const { from, to } = quarterDays(q);
    const [t] = await deps.db.select({ id: truck.id }).from(truck).where(eq(truck.id, id));
    if (!t) throw notFound("Truck not found");
    const zone = await fleetZone(deps.db);
    // Streamed page by page: a quarter of readings every few seconds is too
    // big to build in memory. Each page is its own query in the caller's
    // tenant (the pull runs outside the request's async context).
    const tenant = requireTenantId();
    const pages = positionsCsv(deps.db, id, from, to, zone);
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        try {
          const next = await runInTenant(tenant, () => pages.next());
          if (next.done) ctl.close();
          else ctl.enqueue(encoder.encode(next.value));
        } catch (err) {
          ctl.error(err);
        }
      },
      async cancel() {
        await pages.return(undefined);
      },
    });
    return c.body(body, 200, {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": contentDisposition(`IFTA-${q.year}-Q${q.quarter}-truck-${id}-gps.csv`),
      "cache-control": "private, no-cache",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    });
  });
}
