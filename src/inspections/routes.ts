import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq, inArray } from "drizzle-orm";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import { tabletChoseInspections } from "../core/auth/tabletStore.js";
import type { AppDeps } from "../core/http/deps.js";
import {
  DEFECT_RESOLUTIONS,
  DEFECT_STATUSES,
  INSPECTION_KINDS,
  ITEM_RESULTS,
  MAINTENANCE_CATEGORIES,
  trailer,
  truck,
} from "../db/schema/index.js";
import { featuresOff } from "../features/store.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { listParamsSchema, nothingListed, page, pageSchema } from "../http/pagination.js";
import { featureOff, notFound, tabletFeatureOff } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { Defect, mayAttachFor } from "../maintenance/defectRoutes.js";
import { openDefectsOn, ownEquipment } from "../maintenance/defects.js";
import { classifyRoute } from "../policy/credentials.js";
import { assertTabletFeature } from "../policy/devices.js";
import { presentInspection } from "../policy/inspections.js";
import { presentDefect } from "../policy/maintenance.js";
import { checklistOf, itemsNow, MAX_OWN_ITEMS, setChecklist } from "./checklist.js";
import { REPORT_STATEMENTS, REVIEW_STATEMENT, STANDARD_ITEMS } from "./items.js";
import { reportPdf } from "./pdf.js";
import {
  findReport,
  listReports,
  MAX_AGE_DAYS,
  ownReport,
  REPORTS_PER_HOUR,
  type ReportInput,
  type ReportRecord,
  reportsToReview,
  reviewReport,
  submitReport,
} from "./store.js";

// Driver vehicle inspection reports over HTTP. Drivers and truck tablets work
// under /v1/me/inspections; the office reads reports and sets the company's
// own items under /v1/maintenance/inspections.

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(createRoute({ tags: ["maintenance"], ...r, middleware: [requireScope(scope)] }), {
    kind: "scoped",
    scopes: [scope],
  });

const UNIT_KINDS = ["truck", "trailer"] as const;
const when = z.string().datetime();

const Inspection = z
  .object({
    id: z.string(),
    submissionId: z.string(),
    kind: z.enum(INSPECTION_KINDS),
    truckId: z.string().openapi({ description: "The truck driven, whether or not the report covers it" }),
    truckUnitNumber: z.string(),
    startedAt: when.nullable(),
    inspectedAt: when.openapi({ description: "When it was signed, by the driver's clock" }),
    receivedAt: when.openapi({ description: "When it reached the server: later when there was no signal" }),
    odometer: z.number().int().nullable(),
    notes: z.string().nullable(),
    driverIds: z.array(z.string()).openapi({ description: "The drivers in the truck then" }),
    signature: z.object({
      name: z.string().openapi({ description: "As the driver typed it" }),
      driverId: z.string(),
      driverName: z.string(),
      principalId: z.string().openapi({ description: "The sign-in, or the tablet, it came through" }),
      at: when,
      viaTablet: z.boolean().openapi({
        description: "Signed on the truck's tablet, which nobody signs in to: the driver was picked by name",
      }),
      statement: z.string().openapi({ description: "The words signed" }),
    }),
    units: z.array(
      z.object({
        kind: z.enum(UNIT_KINDS),
        unitId: z.string(),
        unitNumber: z.string(),
        plate: z.string().nullable(),
        plateState: z.string().nullable(),
        condition: z
          .enum(["satisfactory", "defects", "unsafe"])
          .openapi({ description: "As it was reported" }),
        items: z.array(
          z.object({
            key: z.string(),
            label: z.string(),
            required: z.boolean(),
            result: z.enum(ITEM_RESULTS).openapi({
              description:
                "not_answered: the company added the item, and the driver's app did not ask it yet",
            }),
          }),
        ),
        defects: z.array(
          z.object({
            defectId: z.string(),
            itemKey: z.string().nullable(),
            itemLabel: z.string().nullable(),
            category: z.enum(MAINTENANCE_CATEGORIES),
            description: z.string(),
            note: z.string().nullable(),
            unsafe: z.boolean().openapi({ description: "As the driver judged it then" }),
            seenAgain: z.boolean().openapi({ description: "Reported before, and still there" }),
            status: z.enum(DEFECT_STATUSES).openapi({ description: "As it is now" }),
            certification: z
              .object({
                resolution: z.enum(DEFECT_RESOLUTIONS),
                at: when,
                by: z.string(),
                byName: z.string().nullable(),
                note: z.string().nullable(),
                maintenanceId: z.string().nullable(),
                vendor: z.string().nullable(),
              })
              .nullable()
              .openapi({
                description:
                  "The carrier's certification that it was repaired or needs no repair (49 CFR 396.11(a)(3)): who " +
                  "completed the work order or closed the defect. Null: none yet",
              }),
            documentIds: z.array(z.string()),
          }),
        ),
        reviews: z
          .array(
            z.object({
              driverId: z.string(),
              name: z.string(),
              at: when,
              viaTablet: z.boolean(),
              certified: z.boolean().openapi({ description: "Every defect was certified when they signed" }),
              uncertifiedDefectIds: z.array(z.string()),
              statement: z.string(),
            }),
          )
          .openapi({
            description: "Drivers who signed that they reviewed it (49 CFR 396.13), first to last",
          }),
        awaitsReview: z.boolean().openapi({
          description:
            "It is the last report that lists defects on this truck or trailer, and no driver has signed since the last of them was certified. False once a later report lists defects on it: a driver reviews only the last one (49 CFR 396.13)",
        }),
      }),
    ),
  })
  .openapi("InspectionReport");
type InspectionBody = z.infer<typeof Inspection>;

const Item = z
  .object({
    key: z.string(),
    label: z.string(),
    category: z.enum(MAINTENANCE_CATEGORIES),
    required: z.boolean().openapi({ description: "A part 49 CFR 396.11(a)(1) names: it must be answered" }),
  })
  .openapi("InspectionItem");

const Form = z
  .object({
    units: z
      .array(
        z.object({
          kind: z.enum(UNIT_KINDS),
          id: z.string(),
          unitNumber: z.string(),
          outOfService: z.boolean(),
          outOfServiceReason: z.string().nullable(),
          openDefects: z.array(Defect).openapi({
            description:
              "Defects not dealt with yet, newest first. Ask whether each is still there and send it by defectId",
          }),
        }),
      )
      .openapi({
        description: "The truck you are in, then its trailers front to back. Empty: not in a truck",
      }),
    items: z.object({ truck: z.array(Item), trailer: z.array(Item) }),
    toReview: z.array(Inspection).openapi({
      description:
        "Reports to review and sign before driving, for these units (POST /v1/me/inspections/{id}/review)",
    }),
    ask: z.object({ preTrip: z.boolean(), postTrip: z.boolean() }).openapi({
      description:
        "Which reports the company wants every day, even with nothing wrong. A defect found is always to be reported",
    }),
    statements: z.object({ pre_trip: z.string(), post_trip: z.string(), review: z.string() }).openapi({
      description: "What the driver signs. Show it above the signature",
    }),
  })
  .openapi("InspectionForm");

const documentIds = z.array(idField).max(20).optional().openapi({
  description:
    "Photos already uploaded, to a trip of yours for example. Otherwise send the report first, then upload each photo linked to its defect (POST /v1/documents). One that is gone is left out",
});
const NewDefect = z
  .object({
    itemKey: z.string().max(60),
    description: multiLine(2000).pipe(z.string().min(1)),
    unsafe: z.boolean().optional().openapi({ description: "Unsafe to drive: the unit goes out of service" }),
    documentIds,
  })
  .strict();
const KnownDefect = z
  .object({
    defectId: idField.openapi({ description: "One reported before on this unit" }),
    itemKey: z.string().max(60).optional(),
    note: multiLine(2000).optional(),
    unsafe: z
      .boolean()
      .optional()
      .openapi({ description: "true when it has become unsafe. An unsafe defect stays so" }),
    documentIds,
  })
  .strict();
const sheet = {
  items: z
    .array(z.object({ key: z.string().max(60), result: z.enum(["ok", "defect", "not_applicable"]) }).strict())
    .max(100),
  defects: z
    .array(z.union([NewDefect, KnownDefect]))
    .max(40)
    .optional()
    .openapi({
      description: "Every item answered as a defect needs at least one here naming its itemKey",
    }),
};
const Submit = z
  .object({
    submissionId: idField.openapi({
      description: "A UUID the app makes once per report. Sent again, however late, the report is saved once",
    }),
    kind: z.enum(INSPECTION_KINDS),
    truckId: idField.openapi({
      description: "The truck you drive, even when the report covers only a trailer",
    }),
    startedAt: z.string().datetime().optional(),
    inspectedAt: z
      .string()
      .datetime()
      .openapi({
        description: `When the driver signed, not when it is sent; at most ${MAX_AGE_DAYS} days ago`,
      }),
    odometer: z.number().int().min(0).max(10_000_000).nullable().optional(),
    notes: multiLine(2000).optional(),
    signedName: singleLine(200).openapi({ description: "The driver's name, typed as their signature" }),
    driverId: idField.optional().openapi({
      description: "Which driver signed. For a truck's tablet only, where it is required",
    }),
    truck: z.object(sheet).strict().optional(),
    trailers: z
      .array(z.object({ trailerId: idField, ...sheet }).strict())
      .max(3)
      .optional(),
  })
  .strict()
  .openapi("InspectionSubmission");

const ReviewBody = z
  .object({
    signedName: singleLine(200),
    driverId: idField.optional().openapi({ description: "For a truck's tablet only: which driver signed" }),
    reviewedAt: z.string().datetime().optional().openapi({ description: "When they signed. Left out: now" }),
    readAt: z
      .string()
      .datetime()
      .optional()
      .openapi({
        description:
          "When the app last read the report, if it was signed without signal: a repair certified after that was not " +
          "seen. Left out: reviewedAt",
      }),
  })
  .strict()
  .openapi("InspectionReview");

const Id = z.object({ id: z.string() });
const listOf = pageSchema(Inspection);
const flag = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const day = (description: string) =>
  z
    .string()
    .date()
    .optional()
    .openapi({ description: `${description}, where the fleet is (YYYY-MM-DD)` });
const Filters = listParamsSchema.extend({
  sort: sortParam(["inspectedAt"]),
  kind: z.enum(INSPECTION_KINDS).optional(),
  truckId: idField.optional().openapi({ description: "The truck driven" }),
  trailerId: idField.optional().openapi({ description: "A trailer the report covers" }),
  driverId: idField.optional().openapi({ description: "The driver who signed" }),
  withDefects: flag.openapi({
    description: "true: only those that list a defect; false: those that list none",
  }),
  awaitsReview: flag.openapi({
    description:
      "true: only those with a truck or trailer that awaitsReview; false: the others. With trailerId, that trailer",
  }),
  from: day("Signed on or after"),
  to: day("Signed on or before"),
});

const OwnItem = z.object({
  key: z.string(),
  label: z.string(),
  category: z.enum(MAINTENANCE_CATEGORIES).openapi({ description: "What a defect on it is filed under" }),
});
const Checklist = z
  .object({
    standard: z.object({ truck: z.array(Item), trailer: z.array(Item) }).openapi({
      description: "Asked for in every company, and not changeable",
    }),
    truck: z.array(OwnItem).openapi({ description: "Your own items, after the standard ones" }),
    trailer: z.array(OwnItem),
    askPreTrip: z.boolean().openapi({ description: "Apps ask for a pre-trip report every day" }),
    askPostTrip: z.boolean().openapi({ description: "Apps ask for a post-trip report every day" }),
  })
  .openapi("InspectionChecklist");
const ownItems = z
  .array(
    z
      .object({
        key: z.string().max(60).optional().openapi({
          description:
            "Of an item you have, to keep it; left out, it is new. With other words it is another item and gets a new key",
        }),
        label: singleLine(120),
        category: z.enum(MAINTENANCE_CATEGORIES).optional(),
      })
      .strict(),
  )
  .max(MAX_OWN_ITEMS)
  .optional();
const ChecklistPatch = z
  .object({
    truck: ownItems.openapi({ description: "Replaces your truck items; one left out is no longer asked" }),
    trailer: ownItems,
    askPreTrip: z.boolean().optional(),
    askPostTrip: z.boolean().optional(),
  })
  .strict()
  .openapi("InspectionChecklistPatch");

const tabletOff = problemResponse(
  "A truck's tablet whose company switched inspections off (tablet-feature-off), or insufficient_scope",
);
const missingOwn = problemResponse("No such report, or neither yours nor on equipment you drive (not-found)");
const missing = problemResponse("No such report (not-found)");
const pdfBody = {
  description: "The PDF",
  content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } },
};

const formRoute = route(
  {
    method: "get",
    path: "/v1/me/inspections/form",
    operationId: "me.inspectionForm",
    summary: "Everything needed to inspect the truck you are in and its trailers",
    description:
      "The units, what to go through on each, the defects already open, the reports to review before driving and " +
      "the words to sign. Keep it on the phone: an inspection can then be done and signed without signal.",
    responses: { 200: { description: "The form", content: json(Form) }, 403: tabletOff },
  },
  SCOPE.maintenanceReadSelf,
);
const submitRoute = route(
  {
    method: "post",
    path: "/v1/me/inspections",
    operationId: "me.submitInspection",
    summary: "Sign a pre-trip or post-trip inspection report",
    description:
      "One report covers the truck, its trailers or both (49 CFR 396.11). Each new defect becomes a defect record " +
      "as POST /v1/me/defects makes; one reported before is named by defectId and not made twice; one certified as " +
      "repaired that is still there is opened again as a new defect (repeatOfId). An unsafe defect puts its unit out " +
      "of service at once. A report with nothing wrong is welcome and, under federal rules, not required. It may be " +
      "sent long after it was signed: the truck and trailers are judged as they were then. A signed report never " +
      `changes; sign another to correct one. The office is told of new defects, once per report. ${IDEMPOTENT}`,
    request: { body: { content: json(Submit), required: true } },
    responses: {
      200: { description: "Saved already, as it was first sent", content: json(Inspection) },
      201: { description: "The report", content: json(Inspection) },
      400: problemResponse(
        "An item missing, unknown or answered as a defect with no defect named; a time in the future or too old (validation)",
      ),
      403: tabletOff,
      409: problemResponse("Your sign-in has no driver profile (not-a-driver), or idempotency-in-progress"),
      429: problemResponse(
        `${REPORTS_PER_HOUR} in the last hour, or too many writes (too-many-requests); wait Retry-After seconds`,
      ),
      ...keyResponses,
      422: problemResponse(
        "A truck or trailer you did not have then, a driver not in the truck, a defect of another unit or a document " +
          "you may not read (link-unavailable), or the Idempotency-Key was used for another request (idempotency-mismatch)",
      ),
    },
  },
  SCOPE.maintenanceWriteSelf,
);
const ownListRoute = route(
  {
    method: "get",
    path: "/v1/me/inspections",
    operationId: "me.inspections",
    summary: "The inspection reports you signed, newest first",
    description: "For a truck's tablet, its truck's.",
    request: { query: listParamsSchema },
    responses: {
      200: { description: "Reports", content: json(listOf) },
      400: problemResponse("A bad cursor (invalid-cursor)"),
      403: tabletOff,
    },
  },
  SCOPE.maintenanceReadSelf,
);
const ownGetRoute = route(
  {
    method: "get",
    path: "/v1/me/inspections/{id}",
    operationId: "me.getInspection",
    summary: "Read a report you signed, or one on equipment you drive now",
    request: { params: Id },
    responses: {
      200: { description: "The report", content: json(Inspection) },
      403: tabletOff,
      404: missingOwn,
    },
  },
  SCOPE.maintenanceReadSelf,
);
const ownPdfRoute = route(
  {
    method: "get",
    path: "/v1/me/inspections/{id}/pdf",
    operationId: "me.inspectionPdf",
    summary: "A report as a PDF, to show at the roadside",
    request: { params: Id },
    responses: { 200: pdfBody, 403: tabletOff, 404: missingOwn },
  },
  SCOPE.maintenanceReadSelf,
);
const reviewRoute = route(
  {
    method: "post",
    path: "/v1/me/inspections/{id}/review",
    operationId: "me.reviewInspection",
    summary: "Sign that you reviewed the last report before driving",
    description:
      "The driver taking the equipment signs for what the report says of the truck and trailers they have (49 CFR " +
      "396.13). Each defect's certification is kept as it stood. Signing before every defect is certified is " +
      "recorded as such, and the report asks for a signature again once they are. The same signature sent again " +
      `changes nothing. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(ReviewBody), required: true } },
    responses: {
      200: { description: "The report", content: json(Inspection) },
      400: problemResponse("A time in the future, too old, or before the report was signed (validation)"),
      403: tabletOff,
      404: missingOwn,
      409: problemResponse("Your sign-in has no driver profile (not-a-driver), or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  SCOPE.maintenanceWriteSelf,
);
const listRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/inspections",
    operationId: "maintenance.inspections.list",
    summary: "List inspection reports, newest first",
    request: { query: Filters },
    responses: {
      200: { description: "Reports", content: json(sortedPageSchema(Inspection)) },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  SCOPE.maintenanceRead,
);
const getRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/inspections/{id}",
    operationId: "maintenance.inspections.get",
    summary: "Read one inspection report",
    request: { params: Id },
    responses: { 200: { description: "The report", content: json(Inspection) }, 404: missing },
  },
  SCOPE.maintenanceRead,
);
const pdfRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/inspections/{id}/pdf",
    operationId: "maintenance.inspections.pdf",
    summary: "An inspection report as a PDF, for an audit",
    request: { params: Id },
    responses: { 200: pdfBody, 404: missing },
  },
  SCOPE.maintenanceRead,
);
const checklistRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/inspections/checklist",
    operationId: "maintenance.inspections.getChecklist",
    summary: "What drivers are asked to inspect",
    responses: { 200: { description: "The checklist", content: json(Checklist) } },
  },
  SCOPE.maintenanceRead,
);
const patchChecklistRoute = route(
  {
    method: "patch",
    path: "/v1/maintenance/inspections/checklist",
    operationId: "maintenance.inspections.updateChecklist",
    summary: "Add items of your own, or choose which reports are asked for",
    description:
      "Changes what is named. Reports signed before keep the items they had, and one saved without signal before " +
      `the change is still taken. ${IDEMPOTENT}`,
    request: { body: { content: json(ChecklistPatch), required: true } },
    responses: {
      200: { description: "The checklist, after the change", content: json(Checklist) },
      400: problemResponse("A key that is not an item of yours, or an invalid field (validation)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  },
  SCOPE.maintenanceWrite,
);

const noSuchReport = () => notFound("Inspection report not found");
const withStandard = (own: Awaited<ReturnType<typeof checklistOf>>) => ({
  standard: { truck: [...STANDARD_ITEMS.truck], trailer: [...STANDARD_ITEMS.trailer] },
  ...own,
});

// Mounted by mountMaintenanceRoutes, before /v1/maintenance/{id}.
export function mountInspectionRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const shown = (p: SignedIn, r: ReportRecord) => presentInspection(p, r) as InspectionBody;
  // A tablet with only defects switched on holds the same scopes.
  const crew = (c: Context<PrincipalEnv>) => {
    const p = caller(c);
    assertTabletFeature(p, "inspections");
    return p;
  };
  // Whoever signs a report or a review now, or did at signedAt. One signed while
  // the company still used inspections is kept, however late it comes: from a
  // tablet too, if it was chosen to make them.
  const signer = async (c: Context<PrincipalEnv>, signedAt: Date) => {
    const since = (await featuresOff(deps.db)).get("inspections");
    if (!since) return crew(c);
    const p = caller(c);
    if (signedAt >= since) throw featureOff("inspections");
    if (p.kind === "device" && !(await tabletChoseInspections(deps.db, p.truckId)))
      throw tabletFeatureOff(["inspections"]);
    return p;
  };
  const ownOne = async (p: SignedIn, given: string) => {
    const id = idOf(given);
    const row = id ? await findReport(deps.db, id) : undefined;
    if (!row || !ownReport(p, await ownEquipment(deps.db, p), row)) throw noSuchReport();
    return row;
  };
  const anyOne = async (given: string) => {
    const id = idOf(given);
    const row = id ? await findReport(deps.db, id) : undefined;
    if (!row) throw noSuchReport();
    return row;
  };
  const sendPdf = async (c: Context<PrincipalEnv>, row: ReportRecord) => {
    const pdf = await reportPdf(deps.db, row);
    const unit = row.truckUnitNumber.replace(/[^A-Za-z0-9-]/g, "");
    return c.body(pdf as Uint8Array<ArrayBuffer>, 200, {
      "content-type": "application/pdf",
      "content-length": String(pdf.byteLength),
      "content-disposition": `inline; filename="inspection-${unit}-${row.inspectedAt.toISOString().slice(0, 10)}.pdf"`,
      "cache-control": "no-store",
    });
  };

  app.openapi(formRoute, async (c) => {
    const p = crew(c);
    const form = await deps.db.transaction(async (tx) => {
      const own = await ownEquipment(tx, p);
      const { active } = await itemsNow(tx);
      const { askPreTrip, askPostTrip } = await checklistOf(tx);
      const trucks = own.truckId ? await tx.select().from(truck).where(eq(truck.id, own.truckId)) : [];
      const pulled = own.trailerIds.length
        ? await tx.select().from(trailer).where(inArray(trailer.id, own.trailerIds))
        : [];
      const open = await openDefectsOn(tx, own.truckId ? [own.truckId] : [], own.trailerIds);
      const units = [
        ...trucks.map((u) => ({ kind: "truck" as const, u })),
        ...own.trailerIds.flatMap((id) =>
          pulled.filter((t) => t.id === id).map((u) => ({ kind: "trailer" as const, u })),
        ),
      ];
      return {
        units: units.map(({ kind, u }) => ({
          kind,
          id: u.id,
          unitNumber: u.unitNumber,
          outOfService: u.outOfServiceAt !== null,
          outOfServiceReason: u.outOfServiceReason,
          openDefects: open
            .filter((d) => (d.truckId ?? d.trailerId) === u.id)
            .map((d) => presentDefect(p, d) as z.infer<typeof Defect>),
        })),
        items: active,
        toReview: (await reportsToReview(tx, own)).map((r) => shown(p, r)),
        ask: { preTrip: askPreTrip, postTrip: askPostTrip },
        statements: { ...REPORT_STATEMENTS, review: REVIEW_STATEMENT },
      };
    });
    return c.json(form, 200);
  });

  app.openapi(submitRoute, async (c) => {
    const { startedAt, inspectedAt, ...rest } = c.req.valid("json");
    const input: ReportInput = {
      ...rest,
      inspectedAt: new Date(inspectedAt),
      ...(startedAt === undefined ? {} : { startedAt: new Date(startedAt) }),
    };
    const p = await signer(c, input.inspectedAt);
    const authority = authorityFor(deps, c, p, SCOPE.maintenanceWriteSelf);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/me/inspections",
      async (tx, current) => {
        const { report, created } = await submitReport(
          tx,
          { actor: current, mayAttach: mayAttachFor(current) },
          input,
        );
        return { status: created ? 201 : 200, body: shown(current, report) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as InspectionBody, status as 200 | 201);
  });

  app.openapi(ownListRoute, async (c) => {
    const p = crew(c);
    const q = c.req.valid("query");
    const who =
      p.kind === "device"
        ? { truckId: p.truckId }
        : p.driverProfileId
          ? { driverId: p.driverProfileId }
          : null;
    const rows = who
      ? await listReports(deps.db, {
          limit: q.limit,
          offset: q.offset,
          total: q.total,
          ...who,
          ...placeOf({ cursor: q.cursor }),
        })
      : nothingListed(q);
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((r) => shown(p, r)), ...more }, 200);
  });

  app.openapi(ownPdfRoute, async (c) => sendPdf(c, await ownOne(crew(c), c.req.valid("param").id)));

  app.openapi(ownGetRoute, async (c) => {
    const p = crew(c);
    return c.json(shown(p, await ownOne(p, c.req.valid("param").id)), 200);
  });

  app.openapi(reviewRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reviewedAt, readAt, ...rest } = c.req.valid("json");
    const input = {
      ...rest,
      ...(reviewedAt === undefined ? {} : { reviewedAt: new Date(reviewedAt) }),
      ...(readAt === undefined ? {} : { readAt: new Date(readAt) }),
    };
    const p = await signer(c, input.reviewedAt ?? new Date());
    const authority = authorityFor(deps, c, p, SCOPE.maintenanceWriteSelf);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      c.req.path,
      async (tx, current) => {
        const row = id ? await reviewReport(tx, current, id, input) : undefined;
        if (!row) throw noSuchReport();
        return { status: 200, body: shown(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as InspectionBody, 200);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { cursor, sort, ...q } = c.req.valid("query");
    const rows = await listReports(deps.db, {
      ...q,
      ...placeOf({ cursor, sort }),
    });
    const { items, ...more } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((r) => shown(p, r)), ...more }, 200);
  });

  app.openapi(checklistRoute, async (c) => c.json(withStandard(await checklistOf(deps.db)), 200));

  app.openapi(patchChecklistRoute, async (c) => {
    const p = caller(c);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.maintenanceWrite);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      c.req.path,
      async (tx, current) => ({ status: 200, body: withStandard(await setChecklist(tx, current, patch)) }),
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof Checklist>, 200);
  });

  app.openapi(pdfRoute, async (c) => sendPdf(c, await anyOne(c.req.valid("param").id)));

  app.openapi(getRoute, async (c) => c.json(shown(caller(c), await anyOne(c.req.valid("param").id)), 200));
}
