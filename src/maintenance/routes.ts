import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { MAINTENANCE_CATEGORIES, MAINTENANCE_STATUSES, MAINTENANCE_UNIT_KINDS } from "../db/schema/index.js";
import { findDocument } from "../documents/store.js";
import { fleetToday } from "../fleet/common.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { insufficientScope, notFound } from "../http/problems.js";
import { mountInspectionRoutes } from "../inspections/routes.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDocument } from "../policy/documents.js";
import { presentMaintenance, presentProgram } from "../policy/maintenance.js";
import { tenantTunables } from "../tenancy/settings.js";
import { COST_GROUPS, maintenanceCosts } from "./costs.js";
import { mountDefectRoutes } from "./defectRoutes.js";
import { DUE_STATES, dueItems } from "./due.js";
import {
  addProgramUnits,
  createProgram,
  findProgram,
  listPrograms,
  type ProgramRecord,
  removeProgramUnit,
  updateProgram,
  updateProgramUnit,
} from "./programs.js";
import {
  cancelMaintenance,
  completeMaintenance,
  createMaintenance,
  deleteMaintenance,
  findMaintenance,
  listMaintenance,
  type MaintenanceFields,
  type MaintenanceRecordView,
  type MaintenanceWriter,
  reopenMaintenance,
  updateMaintenance,
} from "./store.js";

// Maintenance over HTTP (decisions MA1-MA9): records (work orders), programs
// (preventive maintenance schedules), what is due, and what it cost.

const day = (description: string) =>
  z
    .string()
    .date()
    .openapi({ description: `${description}, YYYY-MM-DD` });
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const odometer = z.number().int().min(0).max(10_000_000).nullable();
const engineHours = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((n) => Math.abs(Math.round(n * 10) - n * 10) < 1e-6, "at most one decimal place")
  .nullable();
const interval = (unit: string, max: number) =>
  z
    .number()
    .int()
    .positive()
    .max(max)
    .nullable()
    .openapi({ description: `Every so many ${unit}` });

// ---- schemas ----

const Maintenance = z
  .object({
    id: z.string(),
    truckId: z.string().nullable(),
    trailerId: z.string().nullable(),
    unitNumber: z.string(),
    category: z.enum(MAINTENANCE_CATEGORIES),
    systemCode: z.string().nullable().openapi({ description: "The three-digit VMRS system code" }),
    description: z.string(),
    notes: z.string().nullable(),
    status: z.enum(MAINTENANCE_STATUSES),
    serviceId: z.string().nullable().openapi({ description: "The program service this job does" }),
    vendor: z.string().nullable(),
    facilityId: z.string().nullable(),
    workOrderRef: z.string().nullable(),
    odometer: z.number().int().nullable(),
    engineHours: z.number().nullable(),
    scheduledFor: z.string().nullable(),
    startedAt: z.string().datetime().nullable(),
    completed: z.object({ on: z.string(), by: z.string() }).nullable(),
    cancelled: z.object({ at: z.string().datetime(), by: z.string(), reason: z.string() }).nullable(),
    annualInspection: z.boolean(),
    outOfService: z.boolean().openapi({
      description: "This record holds its unit out of service until it is completed or cancelled",
    }),
    documentIds: z.array(z.string()),
    defectIds: z.array(z.string()).openapi({ description: "The drivers' defects this job repairs" }),
    costs: z
      .object({
        approved: z.number().openapi({ description: "US dollars, approved expenses naming this record" }),
        submitted: z.number().openapi({ description: "US dollars, expenses waiting for review" }),
        expenseIds: z.array(z.string()),
      })
      .optional()
      .openapi({ description: "With expenses:read" }),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Maintenance");

const fieldShapes = {
  category: z.enum(MAINTENANCE_CATEGORIES),
  systemCode: z
    .string()
    .regex(/^[0-9]{3}$/, "must be a three-digit VMRS system code")
    .nullable()
    .openapi({ description: "The three-digit VMRS system code (such as 013 for brakes)" }),
  description: singleLine(500),
  notes: multiLine(10_000).nullable(),
  serviceId: idField.nullable().openapi({
    description: "The program service this job does; completing it resets that service's reminder",
  }),
  vendor: optionalLine(200),
  facilityId: idField.nullable(),
  workOrderRef: optionalLine(100),
  odometer,
  engineHours,
  scheduledFor: day("The day it is booked for").nullable(),
  startedAt: z
    .string()
    .datetime({ offset: true })
    .nullable()
    .openapi({ description: "Set: the work has started (in_progress)" }),
  annualInspection: z.boolean().openapi({
    description: "An annual inspection (49 CFR 396.17): completing it moves the unit's inspectionDueOn on",
  }),
  outOfService: z.boolean().openapi({
    description: "Hold the unit out of service until this record is completed or cancelled",
  }),
  documentIds: z
    .array(idField)
    .max(20)
    .openapi({ description: "Documents the caller can read; replaces the list" }),
  defectIds: z.array(idField).max(50).openapi({
    description:
      "Defects on the same unit, not resolved, that this job repairs; replaces the list. Completing the job resolves them",
  }),
};

const CompleteFields = {
  completedOn: day("The day the work was done. Left out: today where the fleet is").optional(),
  odometer: odometer.optional(),
  engineHours: engineHours.optional(),
  nextInspectionDueOn: day("An annual inspection: the next one's due date. Left out: a year on").optional(),
};

const CreateBody = z
  .object({
    truckId: idField.optional(),
    trailerId: idField.optional(),
    category: fieldShapes.category,
    description: fieldShapes.description,
    systemCode: fieldShapes.systemCode.optional(),
    notes: fieldShapes.notes.optional(),
    serviceId: fieldShapes.serviceId.optional(),
    vendor: fieldShapes.vendor.optional(),
    facilityId: fieldShapes.facilityId.optional(),
    workOrderRef: fieldShapes.workOrderRef.optional(),
    odometer: fieldShapes.odometer.optional(),
    engineHours: fieldShapes.engineHours.optional(),
    scheduledFor: fieldShapes.scheduledFor.optional(),
    startedAt: fieldShapes.startedAt.optional(),
    annualInspection: fieldShapes.annualInspection.optional(),
    outOfService: fieldShapes.outOfService.optional(),
    documentIds: fieldShapes.documentIds.optional(),
    defectIds: fieldShapes.defectIds.optional(),
    complete: z.object(CompleteFields).strict().optional().openapi({
      description: "Record work already done, completed at once",
    }),
  })
  .strict()
  .openapi("MaintenanceCreate");

const PatchBody = z
  .object(
    Object.fromEntries(Object.entries(fieldShapes).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof fieldShapes]: z.ZodOptional<(typeof fieldShapes)[K]>;
    },
  )
  .strict()
  .openapi("MaintenancePatch");

const CompleteBody = z.object(CompleteFields).strict().openapi("MaintenanceComplete");
const CancelBody = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("MaintenanceCancel");

const bool = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const ListQuery = listParamsSchema.extend({
  status: z.enum(MAINTENANCE_STATUSES).optional(),
  open: bool.openapi({ description: "true: open or in progress" }),
  category: z.enum(MAINTENANCE_CATEGORIES).optional(),
  truckId: idField.optional(),
  trailerId: idField.optional(),
  serviceId: idField.optional(),
  from: day("Completed on or after").optional(),
  to: day("Completed on or before").optional(),
});

const Intervals = z.object({
  everyMiles: z.number().int().nullable(),
  everyEngineHours: z.number().int().nullable(),
  everyDays: z.number().int().nullable(),
});

export const Due = z
  .object({
    unitKind: z.enum(MAINTENANCE_UNIT_KINDS),
    unitId: z.string(),
    unitNumber: z.string(),
    programId: z.string(),
    programName: z.string(),
    serviceId: z.string(),
    serviceName: z.string(),
    category: z.enum(MAINTENANCE_CATEGORIES),
    intervals: Intervals.openapi({ description: "The unit's own where it overrides the program's" }),
    lastDone: z.object({
      on: z.string(),
      odometer: z.number().nullable(),
      engineHours: z.number().nullable(),
      maintenanceId: z.string().nullable().openapi({
        description: "The record that did it; null: counted from the unit's start in the program",
      }),
    }),
    current: z
      .object({
        odometer: z.number().nullable(),
        odometerReadOn: z
          .string()
          .nullable()
          .openapi({
            description:
              "The day it was read, in the fleet's time zone: the position's, the expense's, or for a maintenance " +
              "record the day it was entered or the day the work was done, whichever is earlier. " +
              "Null exactly when odometer is",
          }),
        engineHours: z.number().nullable(),
        engineHoursReadOn: z.string().nullable().openapi({
          description: "The day they were read, as for odometerReadOn. Null exactly when engineHours is",
        }),
      })
      .openapi({
        description:
          "The unit's readings that milesLeft and engineHoursLeft are counted from: the highest known. " +
          "Null: never read (the unit's start in the program is not a reading)",
      }),
    dueOn: z.string().nullable(),
    dueAtMiles: z.number().nullable(),
    dueAtEngineHours: z.number().nullable(),
    daysLeft: z.number().nullable(),
    milesLeft: z.number().nullable(),
    engineHoursLeft: z.number().nullable(),
    needsReading: z
      .boolean()
      .openapi({ description: "Due by miles or engine hours with no reading yet to count from" }),
    state: z.enum(DUE_STATES),
    openMaintenanceId: z.string().nullable().openapi({ description: "An open record already booked for it" }),
  })
  .openapi("MaintenanceDue");

const DueQuery = z.object({
  unitKind: z.enum(MAINTENANCE_UNIT_KINDS).optional(),
  unit: idField.optional().openapi({ description: "One truck or trailer" }),
  programId: idField.optional(),
  state: z
    .enum(["due", ...DUE_STATES])
    .default("due")
    .openapi({ description: "due (the default): due_soon and overdue; or one state" }),
});

const CostsQuery = z.object({
  from: day("Incurred on or after"),
  to: day("Incurred on or before"),
  groupBy: z.enum(COST_GROUPS).default("unit"),
  truckId: idField.optional(),
  trailerId: idField.optional(),
});

const Costs = z
  .object({
    from: z.string(),
    to: z.string(),
    groupBy: z.enum(COST_GROUPS),
    groups: z.array(
      z.object({
        key: z.string().openapi({ description: "The truck's or trailer's id, or the category" }),
        unitKind: z.enum(MAINTENANCE_UNIT_KINDS).nullable(),
        unitNumber: z.string().nullable(),
        records: z.number().int(),
        expenses: z.number().int(),
        approved: z.number().openapi({ description: "US dollars" }),
        byCategory: z.record(z.string(), z.number()),
        miles: z.number().nullable().openapi({
          description: "A truck's miles over the period from its odometer readings; null: unknown",
        }),
        costPerMile: z.number().nullable(),
      }),
    ),
  })
  .openapi("MaintenanceCosts");

const Service = z.object({
  id: z.string(),
  name: z.string(),
  category: z.enum(MAINTENANCE_CATEGORIES),
  everyMiles: z.number().int().nullable(),
  everyEngineHours: z.number().int().nullable(),
  everyDays: z.number().int().nullable(),
});
const ProgramUnit = z.object({
  unitId: z.string(),
  unitNumber: z.string(),
  startedOn: z.string(),
  startOdometer: z.number().int().nullable(),
  startEngineHours: z.number().nullable(),
  overrides: z.record(z.string(), Intervals.partial()),
});
const Program = z
  .object({
    id: z.string(),
    name: z.string(),
    appliesTo: z.enum(MAINTENANCE_UNIT_KINDS),
    notes: z.string().nullable(),
    archived: z.boolean(),
    services: z.array(Service),
    units: z.array(ProgramUnit),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("MaintenanceProgram");

const intervalShapes = {
  everyMiles: interval("miles", 1_000_000).optional(),
  everyEngineHours: interval("engine hours", 100_000).optional(),
  everyDays: interval("days", 3660).optional(),
};
const ServiceBody = z
  .object({
    id: idField.optional().openapi({ description: "Keep this service (its history); left out: a new one" }),
    name: singleLine(100),
    category: z.enum(MAINTENANCE_CATEGORIES),
    ...intervalShapes,
  })
  .strict();
const OverridesBody = z
  .record(idField, z.object(intervalShapes).strict())
  .openapi({ description: "Per service id, this unit's own intervals" });
const UnitBody = z
  .object({
    unitId: idField,
    startedOn: day("Count from this day. Left out: today").optional(),
    startOdometer: odometer.optional(),
    startEngineHours: engineHours.optional(),
    overrides: OverridesBody.optional(),
  })
  .strict();

const ProgramCreate = z
  .object({
    name: singleLine(100),
    appliesTo: z.enum(MAINTENANCE_UNIT_KINDS),
    notes: multiLine(10_000).nullable().optional(),
    services: z.array(ServiceBody).min(1).max(50),
  })
  .strict()
  .openapi("MaintenanceProgramCreate");
const ProgramPatch = z
  .object({
    name: singleLine(100).optional(),
    notes: multiLine(10_000).nullable().optional(),
    archived: z.boolean().optional(),
    services: z.array(ServiceBody).min(1).max(50).optional().openapi({
      description: "Replaces the list: a service left out is removed, one with an id is kept and changed",
    }),
  })
  .strict()
  .openapi("MaintenanceProgramPatch");
const UnitsBody = z
  .object({ units: z.array(UnitBody).min(1).max(500) })
  .strict()
  .openapi("MaintenanceProgramUnits");
const UnitPatch = UnitBody.omit({ unitId: true }).openapi("MaintenanceProgramUnitPatch");
const ProgramsQuery = listParamsSchema.extend({
  archived: z.enum(["false", "true", "any"]).default("false"),
  appliesTo: z.enum(MAINTENANCE_UNIT_KINDS).optional(),
});

const Id = z.object({ id: z.string() });
const UnitParams = z.object({ id: z.string(), unitId: z.string() });

// ---- routes ----

const R = SCOPE.maintenanceRead;
const W = SCOPE.maintenanceWrite;
const D = SCOPE.maintenanceDelete;
const record = (description: string) => ({ description, content: json(Maintenance) });
const program = (description: string) => ({ description, content: json(Program) });
const missing = problemResponse("No such record (not-found)");
const missingProgram = problemResponse("No such program, or the unit is not in it (not-found)");
const linkProblem = problemResponse(
  "A unit, service, facility or document that does not exist, is archived or is not the caller's (link-unavailable), or idempotency-mismatch",
);
const route = <T extends Parameters<typeof createRoute>[0]>(r: T, scope: Scope) =>
  classifyRoute(
    createRoute({ tags: ["maintenance"], ...r, middleware: [requireScope(scope)] }),
    scoped(scope),
  );

const listRoute = route(
  {
    method: "get",
    path: "/v1/maintenance",
    operationId: "maintenance.list",
    summary: "List maintenance records, oldest first",
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Records",
        content: json(z.object({ items: z.array(Maintenance), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  R,
);

const dueRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/due",
    operationId: "maintenance.due",
    summary: "What preventive maintenance is due",
    description:
      "For every truck and trailer in an active program and each service in it: when it was last done, when " +
      "it falls due by days, miles and engine hours, and how far off that is. due_soon is within " +
      "MAINTENANCE_DUE_SOON_DAYS, _MILES or _ENGINE_HOURS; overdue is past any of them. Soonest first.",
    request: { query: DueQuery },
    responses: {
      200: { description: "Due", content: json(z.object({ today: z.string(), items: z.array(Due) })) },
    },
  },
  R,
);

const costsRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/costs",
    operationId: "maintenance.costs",
    summary: "What maintenance cost over a period",
    description:
      "Approved expenses naming a maintenance record, incurred from `from` to `to` inclusive, by truck or " +
      "trailer (with a truck's miles and cost per mile where its odometer readings show them) or by category. " +
      "Needs expenses:read as well.",
    request: { query: CostsQuery },
    responses: {
      200: { description: "Costs", content: json(Costs) },
      400: problemResponse("A bad period or grouping (validation)"),
      403: problemResponse("No expenses:read (insufficient_scope)"),
    },
  },
  R,
);

const getRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/{id}",
    operationId: "maintenance.get",
    summary: "Read one maintenance record",
    request: { params: Id },
    responses: { 200: record("The record"), 404: missing },
  },
  R,
);

const createRecordRoute = route(
  {
    method: "post",
    path: "/v1/maintenance",
    operationId: "maintenance.create",
    summary: "Open a maintenance record (work order), or record work already done",
    description:
      "Names exactly one truckId or trailerId, which never changes. outOfService holds the unit out of " +
      "service until the record is completed or cancelled. With `complete`, the work is recorded done. " +
      `What it cost goes on expenses that name it (maintenanceId). ${IDEMPOTENT}`,
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: record("The new record"),
      400: problemResponse("An invalid field, or not exactly one unit (validation)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
      422: linkProblem,
    },
  },
  W,
);

const updateRoute = route(
  {
    method: "patch",
    path: "/v1/maintenance/{id}",
    operationId: "maintenance.update",
    summary: "Change a maintenance record",
    description:
      "Only the fields given change. A completed or cancelled record takes no startedAt, scheduledFor or " +
      `outOfService true (409 maintenance-state). ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(PatchBody), required: true } },
    responses: {
      200: record("The record as it is now"),
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse("maintenance-state, or idempotency-in-progress"),
      ...keyResponses,
      422: linkProblem,
    },
  },
  W,
);

const completeRoute = route(
  {
    method: "post",
    path: "/v1/maintenance/{id}/complete",
    operationId: "maintenance.complete",
    summary: "Complete a maintenance record",
    description:
      "Releases the unit from out of service if this record put it there and nobody changed it since. " +
      "Completing an annual inspection moves the unit's inspectionDueOn to nextInspectionDueOn, or a year on. " +
      "Completing a program service resets its reminder. A completed record is left as it is. " +
      IDEMPOTENT,
    request: { params: Id, body: { content: json(CompleteBody), required: true } },
    responses: {
      200: record("The record as it is now"),
      400: problemResponse("A date ahead, or nextInspectionDueOn on another record (validation)"),
      404: missing,
      409: problemResponse("Cancelled (maintenance-state), or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);

const cancelRoute = route(
  {
    method: "post",
    path: "/v1/maintenance/{id}/cancel",
    operationId: "maintenance.cancel",
    summary: "Cancel a maintenance record",
    description: `It stays, cancelled, and releases its out-of-service hold. A cancelled record is left as it is. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(CancelBody), required: true } },
    responses: {
      200: record("The record as it is now"),
      400: problemResponse("No reason (validation)"),
      404: missing,
      409: problemResponse("Completed: reopen it first (maintenance-state), or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);

const reopenRoute = route(
  {
    method: "post",
    path: "/v1/maintenance/{id}/reopen",
    operationId: "maintenance.reopen",
    summary: "Reopen a completed or cancelled maintenance record",
    description: `Clears the completion or cancellation; an open record is left as it is. The unit is not put back out of service. ${IDEMPOTENT}`,
    request: { params: Id },
    responses: {
      200: record("The record as it is now"),
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);

const deleteRoute = route(
  {
    method: "delete",
    path: "/v1/maintenance/{id}",
    operationId: "maintenance.delete",
    summary: "Delete a maintenance record entered by mistake",
    description:
      "Only one no expense or document names (409 maintenance-in-use): records are kept (49 CFR 396.3), so " +
      "cancel one instead.",
    request: { params: Id },
    responses: { 204: { description: "Deleted" }, 404: missing, 409: problemResponse("maintenance-in-use") },
  },
  D,
);

const listProgramsRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/programs",
    operationId: "maintenance.programs.list",
    summary: "List maintenance programs",
    request: { query: ProgramsQuery },
    responses: {
      200: {
        description: "Programs",
        content: json(z.object({ items: z.array(Program), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  },
  R,
);

const getProgramRoute = route(
  {
    method: "get",
    path: "/v1/maintenance/programs/{id}",
    operationId: "maintenance.programs.get",
    summary: "Read one maintenance program",
    request: { params: Id },
    responses: { 200: program("The program"), 404: missingProgram },
  },
  R,
);

const createProgramRoute = route(
  {
    method: "post",
    path: "/v1/maintenance/programs",
    operationId: "maintenance.programs.create",
    summary: "Create a maintenance program",
    description:
      "A named list of services for trucks or for trailers, each due every so many miles, engine hours or " +
      `days (at least one). Add units with POST .../units. ${IDEMPOTENT}`,
    request: { body: { content: json(ProgramCreate), required: true } },
    responses: {
      201: program("The new program"),
      400: problemResponse("An invalid field, or a service with no interval (validation)"),
      409: problemResponse("A program by that name exists (name-taken), or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);

const updateProgramRoute = route(
  {
    method: "patch",
    path: "/v1/maintenance/programs/{id}",
    operationId: "maintenance.programs.update",
    summary: "Change a maintenance program",
    description: `A change to a service applies to every unit in the program. Archiving stops its reminders. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(ProgramPatch), required: true } },
    responses: {
      200: program("The program as it is now"),
      400: problemResponse("An invalid field (validation)"),
      404: missingProgram,
      409: problemResponse("name-taken, or idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);

const addUnitsRoute = route(
  {
    method: "post",
    path: "/v1/maintenance/programs/{id}/units",
    operationId: "maintenance.programs.units.add",
    summary: "Put trucks or trailers in a maintenance program",
    description: `Each is counted from startedOn (and startOdometer) until a record completes the service. ${IDEMPOTENT}`,
    request: { params: Id, body: { content: json(UnitsBody), required: true } },
    responses: {
      200: program("The program as it is now"),
      400: problemResponse("An invalid field or override (validation)"),
      404: missingProgram,
      409: problemResponse(
        "Archived, or a unit already in it (maintenance-unit), or idempotency-in-progress",
      ),
      ...keyResponses,
      422: linkProblem,
    },
  },
  W,
);

const updateUnitRoute = route(
  {
    method: "patch",
    path: "/v1/maintenance/programs/{id}/units/{unitId}",
    operationId: "maintenance.programs.units.update",
    summary: "Change a unit's start or its own intervals in a program",
    description: IDEMPOTENT,
    request: { params: UnitParams, body: { content: json(UnitPatch), required: true } },
    responses: {
      200: program("The program as it is now"),
      400: problemResponse("An invalid field or override (validation)"),
      404: missingProgram,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  },
  W,
);

const removeUnitRoute = route(
  {
    method: "delete",
    path: "/v1/maintenance/programs/{id}/units/{unitId}",
    operationId: "maintenance.programs.units.remove",
    summary: "Take a truck or trailer out of a program",
    request: { params: UnitParams },
    responses: { 204: { description: "Removed" }, 404: missingProgram },
  },
  W,
);

type RecordBody = z.infer<typeof Maintenance>;
type ProgramBody = z.infer<typeof Program>;
const noSuchRecord = () => notFound("Maintenance record not found");
const noSuchProgram = () => notFound("Maintenance program not found");

const writerOf = (current: SignedIn): MaintenanceWriter => ({
  actor: current,
  mayAttach: async (tx, documentId) => {
    const doc = await findDocument(tx, documentId);
    return doc !== undefined && (await canReadDocument(tx, current, doc));
  },
});

const toFields = (input: Record<string, unknown>): MaintenanceFields => {
  const { startedAt, complete: _c, truckId: _t, trailerId: _r, ...rest } = input;
  return {
    ...(rest as MaintenanceFields),
    ...(startedAt === undefined
      ? {}
      : { startedAt: startedAt === null ? null : new Date(startedAt as string) }),
  };
};

export function mountMaintenanceRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async <T>(
    c: Context<PrincipalEnv>,
    scope: Scope,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<T | undefined>,
    show: (current: SignedIn, row: T) => unknown,
    none: () => Error,
  ) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => {
        const row = await work(tx, current);
        if (row === undefined) throw none();
        return { status, body: show(current, row) };
      },
      authority.config,
      authority.current,
    );
    return body;
  };
  const runRecord = (
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<MaintenanceRecordView | undefined>,
  ) => run(c, W, method, status, work, presentMaintenance, noSuchRecord) as Promise<RecordBody>;
  const runProgram = (
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<ProgramRecord | undefined>,
  ) => run(c, W, method, status, work, presentProgram, noSuchProgram) as Promise<ProgramBody>;

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const rows = await listMaintenance(deps.db, {
      limit: q.limit,
      status: q.status,
      open: q.open,
      category: q.category,
      truckId: q.truckId,
      trailerId: q.trailerId,
      serviceId: q.serviceId,
      from: q.from,
      to: q.to,
      ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentMaintenance(p, row) as RecordBody), nextCursor }, 200);
  });

  app.openapi(dueRoute, async (c) => {
    const q = c.req.valid("query");
    const { today, items } = await deps.db.transaction(async (tx) => {
      const today = await fleetToday(tx, new Date());
      const tunables = await tenantTunables(tx);
      const items = await dueItems(
        tx,
        { unitKind: q.unitKind, unitId: q.unit, programId: q.programId },
        today,
        tunables,
      );
      return { today, items };
    });
    const wanted = items.filter((i) => (q.state === "due" ? i.state !== "ok" : i.state === q.state));
    return c.json({ today, items: wanted as z.infer<typeof Due>[] }, 200);
  });

  app.openapi(costsRoute, async (c) => {
    const p = caller(c);
    if (!covers(p.scopes, SCOPE.expensesRead)) {
      throw insufficientScope(SCOPE.expensesRead, c.get("scopePrefix"));
    }
    const q = c.req.valid("query");
    const groups = await maintenanceCosts(deps.db, q);
    return c.json(
      {
        from: q.from,
        to: q.to,
        groupBy: q.groupBy,
        groups: groups.map((g) => ({
          key: g.key,
          unitKind: g.unitKind,
          unitNumber: g.unitNumber,
          records: g.records,
          expenses: g.expenses,
          approved: g.approved / 100,
          byCategory: Object.fromEntries(Object.entries(g.byCategory).map(([k, v]) => [k, v / 100])),
          miles: g.miles,
          costPerMile: g.miles ? Math.round((g.approved / g.miles) * 10) / 1000 : null,
        })),
      },
      200,
    );
  });

  app.openapi(createRecordRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await runRecord(c, "POST", 201, (tx, current) =>
      createMaintenance(tx, writerOf(current), {
        ...toFields(input),
        truckId: input.truckId,
        trailerId: input.trailerId,
        category: input.category,
        description: input.description,
        completion: input.complete,
      }),
    );
    return c.json(body, 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await runRecord(c, "PATCH", 200, async (tx, current) =>
      id === null ? undefined : updateMaintenance(tx, writerOf(current), id, toFields(patch)),
    );
    return c.json(body, 200);
  });

  app.openapi(completeRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await runRecord(c, "POST", 200, async (tx, current) =>
      id === null ? undefined : completeMaintenance(tx, current, id, input),
    );
    return c.json(body, 200);
  });

  app.openapi(cancelRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { reason } = c.req.valid("json");
    const body = await runRecord(c, "POST", 200, async (tx, current) =>
      id === null ? undefined : cancelMaintenance(tx, current, id, reason),
    );
    return c.json(body, 200);
  });

  app.openapi(reopenRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await runRecord(c, "POST", 200, async (tx, current) =>
      id === null ? undefined : reopenMaintenance(tx, current, id),
    );
    return c.json(body, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, D);
    await deps.db.transaction(async (tx) => {
      const current = await authority.current(tx);
      if (id === null || !(await deleteMaintenance(tx, current, id))) throw noSuchRecord();
    }, authority.config);
    return c.body(null, 204);
  });

  app.openapi(listProgramsRoute, async (c) => {
    const p = caller(c);
    const q = c.req.valid("query");
    const rows = await listPrograms(deps.db, {
      limit: q.limit,
      archived: q.archived,
      appliesTo: q.appliesTo,
      ...(q.cursor ? { after: decodeIdCursor(q.cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentProgram(p, row) as ProgramBody), nextCursor }, 200);
  });

  app.openapi(getProgramRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findProgram(deps.db, id) : undefined;
    if (!row) throw noSuchProgram();
    return c.json(presentProgram(p, row) as ProgramBody, 200);
  });

  app.openapi(createProgramRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await runProgram(c, "POST", 201, (tx, current) => createProgram(tx, current, input));
    return c.json(body, 201);
  });

  app.openapi(updateProgramRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await runProgram(c, "PATCH", 200, async (tx, current) =>
      id === null ? undefined : updateProgram(tx, current, id, patch),
    );
    return c.json(body, 200);
  });

  app.openapi(addUnitsRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const { units } = c.req.valid("json");
    const body = await runProgram(c, "POST", 200, async (tx, current) =>
      id === null ? undefined : addProgramUnits(tx, current, id, units),
    );
    return c.json(body, 200);
  });

  app.openapi(updateUnitRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const unitId = idOf(params.unitId);
    const patch = c.req.valid("json");
    const body = await runProgram(c, "PATCH", 200, async (tx, current) =>
      id === null || unitId === null ? undefined : updateProgramUnit(tx, current, id, unitId, patch),
    );
    return c.json(body, 200);
  });

  app.openapi(removeUnitRoute, async (c) => {
    const p = caller(c);
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const unitId = idOf(params.unitId);
    const authority = authorityFor(deps, c, p, W);
    await deps.db.transaction(async (tx) => {
      const current = await authority.current(tx);
      if (id === null || unitId === null || !(await removeProgramUnit(tx, current, id, unitId))) {
        throw noSuchProgram();
      }
    }, authority.config);
    return c.body(null, 204);
  });
  mountDefectRoutes(app, deps);
  mountInspectionRoutes(app, deps);
  // Last: /v1/maintenance/{id} would otherwise take /due, /costs, /programs, /defects and /inspections.
  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findMaintenance(deps.db, id) : undefined;
    if (!row) throw noSuchRecord();
    return c.json(presentMaintenance(p, row) as RecordBody, 200);
  });
}
