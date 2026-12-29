import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { assertStillHolds } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { reachFilter } from "../core/auth/reach.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  APPOINTMENT_KINDS,
  CANCEL_REASONS,
  LOAD_KINDS,
  LOAD_STATUSES,
  MILES_SOURCES,
  RATE_ITEM_TYPES,
  SERVICE_TYPES,
  STOP_TYPES,
  TRAILER_TYPES,
} from "../db/schema/index.js";
import { BillableExpense, ExpenseSummary, expensesOf } from "../expenses/summary.js";
import { FACILITY_ISSUES, FACILITY_ISSUES_ARE } from "../facilities/hours.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { arrivalGrace, multiLine, problemResponse, singleLine, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import {
  orderedCursor,
  orderParam,
  statusesParam,
  WINDOW_ORDER,
  windowInOrder,
  windowOf,
  windowParams,
} from "../http/listFilters.js";
import { listParamsSchema, page } from "../http/pagination.js";
import { insufficientScope, notFound } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadLoad, loadReach, presentLoad, showsWholeLoad } from "../policy/loads.js";
import { canReadPositions } from "../policy/positions.js";
import { showsListedStops, tripReach } from "../policy/trips.js";
import { routesBy } from "../routing/demo.js";
import { fillsMiles } from "../routing/fill.js";
import { lastFix, Route } from "../routing/http.js";
import { askSoon } from "../routing/job.js";
import {
  LOAD_LEG_ISSUES,
  loadSuggestionOf,
  MILES_REVIEWS,
  type ReviewedLoadSuggestion,
  type RoutedLeg,
  whileStoodIn,
} from "../routing/legs.js";
import { currentLeg, routeView } from "../routing/route.js";
import type { RouteProvider } from "../routing/router.js";
import { loadFieldOf, loadRoutesOf, loadStillAsked, ownersOfTripId } from "../routing/store.js";
import { loadOwners } from "../trips/coverage.js";
import {
  cancelLoad,
  createLoad,
  deleteLoad,
  fillLoadMiles,
  findLoad,
  type LoadRecord,
  listLoads,
  reinstateLoad,
  updateLoad,
  updateStop,
} from "./store.js";
import { APPOINTMENT_FORMAT } from "./time.js";

// Loads over HTTP: list, read, create, change and delete; change one planned
// stop in place; cancel and reinstate. Invoices are src/invoices/routes.ts. Every
// PATCH changes only the fields it names (issue #20).

const ArrivalGraceView = z
  .object({ minutes: z.number().int(), source: z.enum(["stop", "load", "customer"]).nullable() })
  .openapi({
    description:
      "What counts for the stop, and whose it is: a truck is late only when it comes this many minutes after the " +
      "end of the appointment. Source null: nobody set one, so 0",
  });

const Stop = z
  .object({
    id: z.string().openapi({ description: "Stable through every edit of the stop" }),
    position: z.number().int().openapi({ description: "1 is the first stop" }),
    type: z.enum(STOP_TYPES),
    serviceType: z.enum(SERVICE_TYPES).nullable().openapi({ description: "Null: not known yet" }),
    facility: z.object({ id: z.string(), name: z.string(), city: z.string(), state: z.string() }),
    timezone: z.string().openapi({ description: "The IANA time zone the appointment is shown in" }),
    appointmentKind: z.enum(APPOINTMENT_KINDS).openapi({
      description:
        "to_schedule: not booked yet, no times. fcfs: first come, first served within the window. appointment: " +
        "a booked time or window",
    }),
    appointmentStart: z.string().nullable().openapi({
      description: "Local time in the stop's time zone, with its offset; null while to be scheduled",
      example: "2026-12-04T15:00:00-06:00",
    }),
    appointmentEnd: z
      .string()
      .nullable()
      .openapi({ description: "The end of a window; null for a set time" }),
    reference: z.string().nullable().openapi({ description: "Pickup or delivery number" }),
    label: z.string().nullable().openapi({
      description: "Shown in place of the facility's name (Bldg 1A); a trip stop's own label wins",
    }),
    notes: z.string().nullable(),
    arrivalGraceMinutes: z.number().int().nullable().openapi({
      description: "This stop's own, over the load's and the customer's; null: none of its own",
    }),
    arrivalGrace: ArrivalGraceView,
    facilityIssues: z.array(z.enum(FACILITY_ISSUES)).openapi({ description: FACILITY_ISSUES_ARE }),
    trip: z
      .object({
        id: z.string(),
        tripNumber: z.string(),
        actualArrival: z
          .string()
          .nullable()
          .openapi({ description: "In the stop's time zone, with its offset" }),
        actualDeparture: z.string().nullable(),
      })
      .nullable()
      .openapi({
        description: "The trip stop that works this stop, on a trip not cancelled; null when none",
      }),
  })
  .openapi("LoadStop");

const RateItem = z
  .object({
    id: z
      .string()
      .openapi({ description: "Stable through every edit of the line, and through cancel and reinstate" }),
    type: z.enum(RATE_ITEM_TYPES),
    description: z.string().nullable(),
    amount: z.number().openapi({ description: "In the fleet's currency; negative for a deduction" }),
    billedOn: z
      .object({ invoiceId: z.string(), invoiceNumber: z.string() })
      .nullable()
      .optional()
      .openapi({
        description:
          "The invoice that is not void billing this line; null while unbilled. A billed line cannot change until " +
          "that invoice is voided; an unbilled line on an invoiced load goes on a supplemental invoice",
      }),
  })
  .openapi("LoadRateItem");

const SuggestedMiles = z
  .object({
    miles: z.number().nullable().openapi({
      description: "From the first pickup to the last delivery. Null while a leg is not known",
    }),
    status: z.enum(["ready", "pending", "incomplete"]).openapi({
      description:
        "ready: miles is known. pending: the routing service has yet to answer for a leg; read the load again " +
        "shortly. incomplete: a leg can't be routed, or the stops are not all there (issues)",
    }),
    issues: z.array(z.enum(LOAD_LEG_ISSUES)).openapi({
      description:
        "no_delivery: the last stop is a pickup, so where its freight goes is not known. no_coordinates: a " +
        "facility has none. no_route: no truck route joins two stops",
    }),
    legs: z
      .array(z.object({ stopId: z.string(), miles: z.number().nullable() }))
      .openapi({ description: "The drive to each stop after the first, in order" }),
    review: z
      .enum(MILES_REVIEWS)
      .nullable()
      .openapi({
        description:
          "Why a person should look at an open load's miles. incomplete: there are none and the route can't give " +
          "them (issues). differs: entered miles are over 5 miles and 10% away from the route's (20% where the built-in map gave a leg). empty: the route " +
          "gives them, but they are not filled in (it is the built-in map's, or MILES_FILL is suggest). Null when there is nothing to do",
      }),
  })
  .openapi("LoadSuggestedMiles");

const Load = z
  .object({
    id: z.string(),
    loadNumber: z.string(),
    status: z.enum(LOAD_STATUSES).optional().openapi({
      description:
        "open, cancelled or invoiced. Whether it is on a trip or delivered is the trips' to say: see deliveredAt and each stop's trip.",
    }),
    kind: z.enum(LOAD_KINDS).optional().openapi({
      description:
        "freight moves between stops; administrative is billing with nothing to move, and has no stops",
    }),
    customer: z
      .object({ id: z.string(), name: z.string() })
      .optional()
      .openapi({ description: "Who the load is billed to" }),
    customerRef: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: "The customer's reference for the load" }),
    commodity: z.string().nullable().optional(),
    weightLbs: z.number().int().nullable().optional(),
    pieceCount: z.number().int().nullable().optional(),
    equipmentType: z
      .enum(TRAILER_TYPES)
      .nullable()
      .optional()
      .openapi({ description: "The trailer type the load needs" }),
    miles: z
      .number()
      .nullable()
      .optional()
      .openapi({
        description:
          "Entered by a person, or filled in from the truck route (milesSource) and kept in step with the planned " +
          "stops while the load is open",
      }),
    milesSource: z
      .enum(MILES_SOURCES)
      .nullable()
      .optional()
      .openapi({
        description:
          "entered: a person's number, never changed by the server. calculated: the truck route's. Null with no " +
          "miles. PATCH miles with null to go back to the calculated number",
      }),
    suggestedMiles: SuggestedMiles.nullable()
      .optional()
      .openapi({
        description:
          "Road miles from the server's routing service or its built-in map, worked out from the planned stops each " +
          "time the load is read, whether or not a trip carries it. A routing service's fill in miles where nobody " +
          "entered them, and the built-in map's only if the company says so (MILES_FILL). Null with fewer than two " +
          "stops, when the server has routing off, and where " +
          "they were not known before the load was cancelled or invoiced, was delivered over 30 days ago, or went " +
          "30 days past its last appointment and last change.",
      }),
    cargoValue: z.number().nullable().optional().openapi({
      description: "What the freight is worth; dispatch warns when it is more than the cargo cover",
    }),
    hazmat: z.boolean().openapi({
      description:
        "Placarded hazardous materials; dispatch warns without a hazmat registration or a driver with the H or X endorsement",
    }),
    specialInstructions: z.string().nullable().openapi({ description: "For the driver" }),
    notes: z.string().nullable().optional().openapi({ description: "For the office only" }),
    arrivalGraceMinutes: z
      .number()
      .int()
      .nullable()
      .optional()
      .openapi({ description: "The load's own, over the customer's; null: none of its own" }),
    tags: z.array(z.string()).optional(),
    deliveredAt: z.string().datetime().nullable().optional().openapi({
      description:
        "The last delivery's departure, once every delivery stop is departed on a trip not cancelled; a freight load is invoiced from then",
    }),
    stops: z.array(Stop).optional().openapi({ description: "The planned pickups and deliveries, in order" }),
    rateItems: z
      .array(RateItem)
      .optional()
      .openapi({ description: "What the customer pays. With rates:read only." }),
    rateTotal: z.number().optional().openapi({ description: "The sum of rateItems. With rates:read only." }),
    bookedRateItems: z.array(RateItem).optional().openapi({
      description:
        "On a cancelled load, the lines it carried when cancelled, kept when rateItems are replaced (by a TONU fee, say) and put back on reinstatement. Empty otherwise. With rates:read only.",
    }),
    cancellation: z
      .object({
        reason: z.enum(CANCEL_REASONS),
        note: z.string().nullable(),
        cancelledAt: z.string().datetime(),
        cancelledBy: z.string(),
      })
      .nullable()
      .optional(),
    invoice: z
      .object({
        id: z.string().openapi({ description: "Read it whole at /v1/invoices/{id}" }),
        invoiceNumber: z.string(),
        invoicedOn: z.string().openapi({ description: "The invoice date, YYYY-MM-DD" }),
        dueOn: z.string().openapi({ description: "YYYY-MM-DD" }),
        status: z.enum(["issued", "partial", "paid"]),
      })
      .nullable()
      .optional(),
    createdBy: z.string().optional().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime().optional(),
    updatedAt: z.string().datetime().optional(),
    expenses: ExpenseSummary.optional(),
    billableExpenses: z.array(BillableExpense).optional().openapi({
      description: "Approved expenses marked billable. Shown on a single read, with expenses:read",
    }),
  })
  .openapi("Load", {
    description:
      "A caller with only loads:read:self (a driver, a truck device) sees id, loadNumber, hazmat and " +
      "specialInstructions and no other field. Every other caller sees them all, but for those that name a scope.",
  });

const appointmentIn = z
  .string()
  .max(40)
  .openapi({ description: `A local time in the stop's time zone, or with an offset: ${APPOINTMENT_FORMAT}` });

const stopFields = {
  type: z.enum(STOP_TYPES),
  serviceType: z.enum(SERVICE_TYPES).nullable().openapi({
    description: "pickup: pre_loaded, live_load or relay; delivery: live_unload, drop_and_hook or relay",
  }),
  facilityId: idField.openapi({
    description: "A facility; a newly named one must be active (409 facility-unavailable)",
  }),
  timezone: timeZone.openapi({
    description:
      "Left out: the facility's time zone when the facility is new to the stop, else the stop's own. Needed " +
      "when the facility has none yet. Changing it keeps the appointment instants unless they are given too.",
  }),
  appointmentKind: z.enum(APPOINTMENT_KINDS).openapi({
    description:
      "Left out: appointment when appointmentStart is given (fcfs stays fcfs), else the stop's own, else " +
      "to_schedule for a new stop. to_schedule clears the times; fcfs needs appointmentEnd.",
  }),
  appointmentStart: appointmentIn,
  appointmentEnd: appointmentIn.nullable(),
  reference: optionalLine(100),
  label: optionalLine(100),
  notes: multiLine(10_000).nullable(),
  arrivalGraceMinutes: arrivalGrace.openapi({
    description: "Minutes after the appointment a truck may come and not be late; 0: none. Null: the load's",
  }),
};

const NewStop = z
  .object({
    type: stopFields.type,
    serviceType: stopFields.serviceType.optional(),
    facilityId: stopFields.facilityId,
    timezone: stopFields.timezone.optional(),
    appointmentKind: stopFields.appointmentKind.optional(),
    appointmentStart: stopFields.appointmentStart.optional(),
    appointmentEnd: stopFields.appointmentEnd.optional(),
    reference: stopFields.reference.optional(),
    label: stopFields.label.optional(),
    notes: stopFields.notes.optional(),
    arrivalGraceMinutes: stopFields.arrivalGraceMinutes.optional(),
  })
  .strict()
  .openapi("LoadStopCreate");

const StopEditFields = {
  type: stopFields.type.optional(),
  serviceType: stopFields.serviceType.optional(),
  facilityId: stopFields.facilityId.optional(),
  timezone: stopFields.timezone.optional(),
  appointmentKind: stopFields.appointmentKind.optional(),
  appointmentStart: stopFields.appointmentStart.optional(),
  appointmentEnd: stopFields.appointmentEnd.optional(),
  reference: stopFields.reference.optional(),
  label: stopFields.label.optional(),
  notes: stopFields.notes.optional(),
  arrivalGraceMinutes: stopFields.arrivalGraceMinutes.optional(),
};

const StopPatch = z.object(StopEditFields).strict().openapi("LoadStopPatch");

const StopListEntry = z
  .object({
    id: idField.optional().openapi({
      description: "An existing stop of this load: only the fields given change. Left out: a new stop.",
    }),
    ...StopEditFields,
  })
  .strict()
  .openapi("LoadStopEntry");

const MAX_AMOUNT = 999_999_999.99;
const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
const rateFields = {
  type: z.enum(RATE_ITEM_TYPES),
  description: optionalLine(200),
  amount: z
    .number()
    .min(-MAX_AMOUNT)
    .max(MAX_AMOUNT)
    .refine(twoPlaces, "at most two decimal places")
    .openapi({ example: 2068.05 }),
};
const RateItemIn = z
  .object({
    type: rateFields.type,
    description: rateFields.description.optional(),
    amount: rateFields.amount,
  })
  .strict()
  .openapi("LoadRateItemInput");
const RateItemEntry = z
  .object({
    id: idField.optional().openapi({
      description:
        "An existing line of this load: only the fields given change, and the line keeps its id. Left out: a " +
        "new line, which needs type and amount.",
    }),
    type: rateFields.type.optional(),
    description: rateFields.description.optional(),
    amount: rateFields.amount.optional(),
  })
  .strict()
  .refine((r) => r.id !== undefined || (r.type !== undefined && r.amount !== undefined), {
    message: "a new line needs type and amount",
  })
  .openapi("LoadRateItemEntry");

const tags = z
  .array(singleLine(64))
  .max(50)
  .transform((list) => [...new Set(list.map((t) => t.toLowerCase()))])
  .openapi({ description: "Stored lowercase, each once, in the order given" });

const loadFields = {
  loadNumber: singleLine(64).openapi({
    description: "Unique per customer among loads not cancelled, ignoring case (409 load-number-taken)",
  }),
  customerId: idField.openapi({ description: "An active customer (409 customer-unavailable otherwise)" }),
  kind: z.enum(LOAD_KINDS),
  customerRef: optionalLine(100),
  commodity: optionalLine(200),
  weightLbs: z.number().int().min(0).max(1_000_000).nullable(),
  pieceCount: z.number().int().min(0).max(1_000_000).nullable(),
  equipmentType: z.enum(TRAILER_TYPES).nullable(),
  miles: z
    .number()
    .min(0)
    .max(9_999_999)
    .refine((n) => Math.abs(Math.round(n * 10) - n * 10) < 1e-6, "at most one decimal place")
    .nullable(),
  cargoValue: z
    .number()
    .min(0)
    .max(9_999_999_999.99)
    .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, "at most two decimal places")
    .nullable(),
  hazmat: z.boolean(),
  specialInstructions: multiLine(10_000).nullable(),
  notes: multiLine(10_000).nullable(),
  arrivalGraceMinutes: arrivalGrace.openapi({
    description:
      "Minutes after its appointments a truck may come and not be late; 0: none. Null: the customer's. Can be " +
      "changed on an invoiced load too",
  }),
  tags,
  rateItems: z.array(RateItemIn).max(100).openapi({
    description: "The whole list, replacing any before. Needs rates:write as well (403 insufficient_scope).",
  }),
};

const CreateBody = z
  .object({
    loadNumber: loadFields.loadNumber.optional().openapi({
      description: "Left out: the next LD-<year>-<n>. Unique per customer among loads not cancelled.",
    }),
    customerId: loadFields.customerId,
    kind: loadFields.kind.optional().openapi({ description: "freight when left out" }),
    customerRef: loadFields.customerRef.optional(),
    commodity: loadFields.commodity.optional(),
    weightLbs: loadFields.weightLbs.optional(),
    pieceCount: loadFields.pieceCount.optional(),
    equipmentType: loadFields.equipmentType.optional(),
    miles: loadFields.miles.optional(),
    cargoValue: loadFields.cargoValue.optional(),
    hazmat: loadFields.hazmat.optional(),
    specialInstructions: loadFields.specialInstructions.optional(),
    notes: loadFields.notes.optional(),
    arrivalGraceMinutes: loadFields.arrivalGraceMinutes.optional(),
    tags: loadFields.tags.optional(),
    stops: z.array(NewStop).max(50).optional(),
    rateItems: loadFields.rateItems.optional(),
  })
  .strict()
  .refine((b) => b.kind !== "administrative" || !b.stops?.length, {
    message: "an administrative load has no stops",
    path: ["stops"],
  })
  .openapi("LoadCreate");

const PatchBody = z
  .object({
    loadNumber: loadFields.loadNumber.optional(),
    customerId: loadFields.customerId.optional(),
    kind: loadFields.kind.optional().openapi({
      description: "Fixed at creation: the same kind is accepted, another is refused (409 load-kind-fixed)",
    }),
    customerRef: loadFields.customerRef.optional(),
    commodity: loadFields.commodity.optional(),
    weightLbs: loadFields.weightLbs.optional(),
    pieceCount: loadFields.pieceCount.optional(),
    equipmentType: loadFields.equipmentType.optional(),
    miles: loadFields.miles.optional(),
    cargoValue: loadFields.cargoValue.optional(),
    hazmat: loadFields.hazmat.optional(),
    specialInstructions: loadFields.specialInstructions.optional(),
    notes: loadFields.notes.optional(),
    arrivalGraceMinutes: loadFields.arrivalGraceMinutes.optional(),
    tags: loadFields.tags.optional(),
    stops: z
      .array(StopListEntry)
      .max(50)
      .optional()
      .openapi({
        description:
          "The whole list of stops, in order: an entry with an id edits that stop (only the fields it names), " +
          "one without is a new stop, and a stop left out is removed. To change one stop, PATCH " +
          "/v1/loads/{id}/stops/{stopId} instead.",
      }),
    rateItems: z
      .array(RateItemEntry)
      .max(100)
      .optional()
      .openapi({
        description:
          "The whole list of revenue lines, in order: an entry with an id edits that line (only the fields it " +
          "names), one without is a new line, and a line left out is removed. A list that matches the lines " +
          "as they are changes nothing. Needs rates:write as well (403 insufficient_scope).",
      }),
  })
  .strict()
  .openapi("LoadPatch");

const CancelBody = z
  .object({
    reason: z.enum(CANCEL_REASONS),
    note: multiLine(2_000).nullable().optional().openapi({ description: "Needed for reason other" }),
  })
  .strict()
  .refine((b) => b.reason !== "other" || (b.note ?? null) !== null, {
    message: "reason other needs a note",
    path: ["note"],
  })
  .openapi("LoadCancellation");

const ListQuery = listParamsSchema
  .extend({
    status: statusesParam(LOAD_STATUSES),
    customerId: idField.optional(),
    facilityId: idField.optional().openapi({ description: "Only loads with a stop at this facility" }),
    tag: singleLine(64)
      .transform((t) => t.toLowerCase())
      .optional()
      .openapi({ description: "Only loads with this tag" }),
    q: singleLine(200)
      .optional()
      .openapi({
        description:
          "Text found anywhere, ignoring case, in the load number, the customer's reference or name, the number of " +
          "a trip working one of its stops, or a stop's reference, label, facility, or city and state (such as " +
          "Dallas, TX)",
      }),
    ...windowParams("loads"),
    pickupFrom: z
      .string()
      .date()
      .optional()
      .openapi({
        description:
          "Only loads whose first pickup's appointment falls on or after this date (YYYY-MM-DD) in the stop's own " +
          "time zone. A load whose first pickup is still to be scheduled never matches a pickup-date filter.",
      }),
    pickupTo: z.string().date().optional().openapi({
      description:
        "Only loads whose first pickup's appointment falls on or before this date (YYYY-MM-DD), as pickupFrom",
    }),
    order: orderParam,
    sort: sortParam(["loadNumber", "customerName", "firstAppointment", "lastAppointment", "rateTotal"]),
  })
  .refine(windowInOrder, WINDOW_ORDER)
  .refine((q) => !q.pickupFrom || !q.pickupTo || q.pickupFrom <= q.pickupTo, {
    message: "pickupTo is before pickupFrom",
    path: ["pickupTo"],
  });
const LoadId = z.object({ id: z.string() });
const StopId = z.object({ id: z.string(), stopId: z.string() });

const scoped = (scope: Scope) => ({ kind: "scoped", scopes: [scope] }) as const;
const readScoped = { kind: "scoped", scopes: [SCOPE.loadsRead, SCOPE.loadsReadSelf] } as const;
const missing = problemResponse("No such load (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const loadAnswer = (description: string) => ({ description, content: json(Load) });

const writeConflicts =
  "The customer is missing or archived (customer-unavailable), a newly named facility is missing or archived " +
  "or has no time zone and none was given (facility-unavailable), the number is taken (load-number-taken), " +
  "an administrative load would have stops (load-has-stops), a stop being removed is on a trip (load-on-trip), " +
  "or idempotency-in-progress";

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/loads",
    tags: ["loads"],
    operationId: "loads.list",
    summary: "List loads, oldest first unless asked",
    description:
      "With loads:read:self, only the loads with a stop on one of the caller's trips (not cancelled), each " +
      "showing its id, load number and special instructions only. from and to keep the loads whose span meets " +
      "that window. The span runs from the earliest to the latest time of the load's stops: a stop reached on a " +
      "trip counts from its arrival to its departure, one not reached yet from its appointment's start to its " +
      "end, widened to the trip's ETA for a caller who reads every trip's stops (trips:read with stops:read). An " +
      "open load reached at a stop and not yet delivered always takes in now, and a load with no " +
      "times never matches.",
    middleware: [requireScope(SCOPE.loadsRead, SCOPE.loadsReadSelf)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Loads",
        content: json(sortedPageSchema(Load)),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
      403: problemResponse(
        "A filter other than paging and order, or a sort other than loadNumber, with loads:read:self only " +
          "(insufficient_scope naming loads:read): which loads match, or their order, would show fields the caller " +
          "does not see. Also sort=rateTotal without rates:read",
      ),
    },
  }),
  readScoped,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/loads/{id}",
    tags: ["loads"],
    operationId: "loads.get",
    summary: "Read one load",
    description:
      "With loads:read:self, a load with a stop on one of the caller's trips (not cancelled), showing its id, " +
      "load number and special instructions only; any other is not found.",
    middleware: [requireScope(SCOPE.loadsRead, SCOPE.loadsReadSelf)],
    request: { params: LoadId },
    responses: { 200: loadAnswer("The load"), 404: missing },
  }),
  readScoped,
);

const mapRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/loads/{id}/route",
    tags: ["loads"],
    operationId: "loads.route",
    summary: "Read a load's route, to draw on a map",
    description:
      "The way a truck drives between the load's planned stops, leg by leg, whether or not a trip carries it. " +
      "Which part is driven comes from the trips that do. A trip's own route goes by its own stops " +
      "(/v1/trips/{id}/route).",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { params: LoadId },
    responses: { 200: { description: "The route", content: json(Route) }, 404: missing },
  }),
  scoped(SCOPE.loadsRead),
);

const createLoadRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/loads",
    tags: ["loads"],
    operationId: "loads.create",
    summary: "Create a load",
    description: `With its planned stops and revenue lines, if known. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: loadAnswer("The new load"),
      400: problemResponse("An invalid field or appointment time (validation)"),
      403: problemResponse("rateItems given without rates:write (insufficient_scope)"),
      409: problemResponse(writeConflicts),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.loadsWrite),
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/loads/{id}",
    tags: ["loads"],
    operationId: "loads.update",
    summary: "Change a load",
    description:
      "Only the fields given change: nothing else is recomputed or cleared. null clears an optional field. " +
      "An invoiced load takes changes to notes and tags only (409 load-invoiced). kind is fixed at creation " +
      "(409 load-kind-fixed). A patch that changes nothing " +
      `writes nothing and answers with the load. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: LoadId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: loadAnswer("The load as it is now"),
      400: problemResponse("An invalid field, appointment time or stop id (validation)"),
      403: problemResponse("rateItems given without rates:write (insufficient_scope)"),
      404: missing,
      409: problemResponse(
        `The load is invoiced (load-invoiced), its kind would change (load-kind-fixed), ${writeConflicts}`,
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.loadsWrite),
);

const updateStopRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/loads/{id}/stops/{stopId}",
    tags: ["loads"],
    operationId: "loads.updateStop",
    summary: "Change one planned stop",
    description:
      "Only the fields given change, on this stop alone; the load's other fields and stops stay as they are. " +
      `${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: StopId, body: { content: json(StopPatch), required: true } },
    responses: {
      200: loadAnswer("The load as it is now"),
      400: problemResponse("An invalid field or appointment time (validation)"),
      404: problemResponse("No such load, or the load has no such stop (not-found)"),
      409: problemResponse(`The load is invoiced (load-invoiced), ${writeConflicts}`),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.loadsWrite),
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/loads/{id}",
    tags: ["loads"],
    operationId: "loads.delete",
    summary: "Delete a load",
    description:
      "For an open load entered by mistake. A load that is or ever was invoiced is refused (409 load-invoiced), " +
      "and so is a cancelled one, which is kept as a record (409 load-cancelled), and one a trip uses, cancelled " +
      `trips included (409 load-on-trip). ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsDelete)],
    request: { params: LoadId },
    responses: {
      204: { description: "Deleted" },
      404: missing,
      409: problemResponse(
        "The load is or was invoiced (load-invoiced), is cancelled (load-cancelled) or is used by a trip (load-on-trip), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.loadsDelete),
);

const cancelRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/loads/{id}/cancellation",
    tags: ["loads"],
    operationId: "loads.cancel",
    summary: "Cancel a load, or change why",
    description:
      "tonu (truck ordered, not used) is a reason like the others; a load cancelled as a TONU can still be " +
      "invoiced, for the TONU fee. An invoiced load is refused (409 load-invoiced). The load's other fields, " +
      "revenue lines included, stay as they are, and a copy of its revenue lines is kept as bookedRateItems, so " +
      "replacing them with a TONU fee loses nothing. A load a trip carries (not cancelled) is refused (409 " +
      `load-on-trip): cancel the trip first, as a TONU when the truck was dispatched. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsCancel)],
    request: { params: LoadId, body: { content: json(CancelBody), required: true } },
    responses: {
      200: loadAnswer("The load as it is now"),
      400: problemResponse("An invalid reason, or reason other without a note (validation)"),
      404: missing,
      409: problemResponse(
        "The load is invoiced (load-invoiced) or on a trip (load-on-trip), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.loadsCancel),
);

const reinstateRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/loads/{id}/cancellation",
    tags: ["loads"],
    operationId: "loads.reinstate",
    summary: "Reinstate a cancelled load",
    description:
      "The load is open again, with the revenue lines it had when cancelled (bookedRateItems) put back under " +
      "their own ids. When that changes the lines (they were replaced while cancelled, by a TONU fee say), it " +
      "needs rates:write as well (403 insufficient_scope). A load that is not cancelled is left as it is. " +
      "Refused for an invoiced load " +
      `(409 load-invoiced) or when another live load of the customer has its number now (409 load-number-taken). ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsCancel)],
    request: { params: LoadId },
    responses: {
      200: loadAnswer("The load as it is now"),
      403: problemResponse(
        "Putting the booked lines back would change the lines, without rates:write (insufficient_scope)",
      ),
      404: missing,
      409: problemResponse("load-invoiced, load-number-taken, or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.loadsCancel),
);

const noSuchLoad = () => notFound("Load not found");
type LoadBody = z.infer<typeof Load>;

export function mountLoadRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  // One write to one load, as the caller is now, under its Idempotency-Key.
  const write = async (
    c: Context<PrincipalEnv>,
    scope: Scope,
    method: string,
    path: string,
    run: (tx: Tx, current: SignedIn) => Promise<LoadRecord | undefined>,
  ) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      path,
      async (tx, current) => {
        const row = await run(tx, current);
        if (!row) throw noSuchLoad();
        return { status: 200, body: await afterWrite(tx, current, row) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return body as LoadBody;
  };
  // The miles suggested for a load, for a caller shown them. A load no longer
  // asked about has them only if they were known.
  const suggestedFrom = (
    p: SignedIn,
    row: LoadRecord,
    by: RouteProvider | null,
    legs: RoutedLeg[] = [],
  ): ReviewedLoadSuggestion | null => {
    const s = showsWholeLoad(p) ? loadSuggestionOf(legs, row.stops.at(-1)?.type === "delivery") : null;
    if (!s || (s.status === "pending" && !loadStillAsked(row))) return null;
    const field = loadFieldOf(row, legs, row.stops.at(-1)?.type === "delivery");
    return whileStoodIn(s, legs, row.status === "open" ? [field] : [], {
      provider: by,
      asked: loadStillAsked(row),
    });
  };
  const suggestions = async (
    p: SignedIn,
    rows: LoadRecord[],
  ): Promise<Map<string, ReviewedLoadSuggestion | null>> => {
    if (!deps.config.routing || !showsWholeLoad(p)) return new Map();
    const by = await routesBy(deps);
    const routes = await loadRoutesOf(
      deps.db,
      rows.map((row) => row.id),
    );
    return new Map(rows.map((row) => [row.id, suggestedFrom(p, row, by, routes.get(row.id))]));
  };
  // After a write to a load: its answer, with its miles filled in or kept in
  // step (without a routing service, only a number filled in before). A leg nobody
  // has asked about yet is queued with this write (a trip's legs go first).
  const afterWrite = async (tx: Tx, p: SignedIn, written: LoadRecord) => {
    if (!deps.config.routing && written.milesSource !== "calculated") return presentLoad(p, written);
    const fills = await fillsMiles(tx, await routesBy(deps));
    const row = (await fillLoadMiles(tx, written.id, fills)) ?? written;
    if (!deps.config.routing) return presentLoad(p, row);
    const legs = (await loadRoutesOf(tx, [row.id])).get(row.id);
    if (loadStillAsked(row) && legs?.some((l) => l.why === "waiting")) await askSoon(tx);
    return presentLoad(p, row, suggestedFrom(p, row, await routesBy(deps), legs));
  };
  const loadPath = (c: Context<PrincipalEnv>, id: string | null, suffix = "") =>
    id === null ? c.req.path : `/v1/loads/${id}${suffix}`;

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const {
      limit,
      offset,
      total,
      cursor,
      status,
      customerId,
      facilityId,
      tag,
      q,
      pickupFrom,
      pickupTo,
      from,
      to,
      order,
      sort,
    } = c.req.valid("query");
    const carrier = reachFilter<{ driverId: string } | { truckId: string } | "none" | undefined>(
      loadReach(p),
      {
        all: () => undefined,
        nothing: () => "none",
        driver: (driverId) => ({ driverId }),
        truck: (truckId) => ({ truckId }),
      },
    );
    // The caller sees only id, number and instructions of its own loads; a
    // filter on anything else would tell it the rest by what matches.
    if (
      carrier !== undefined &&
      ([status, customerId, facilityId, tag, q, pickupFrom, pickupTo, from, to].some(
        (f) => f !== undefined,
      ) ||
        (sort && !sort.endsWith("loadNumber")))
    ) {
      throw insufficientScope(SCOPE.loadsRead, c.get("scopePrefix"));
    }
    if (sort?.endsWith("rateTotal")) assertStillHolds(p, SCOPE.ratesRead, c.get("scopePrefix"));
    const window = windowOf({ from, to });
    const rows = await listLoads(deps.db, {
      limit,
      offset,
      total,
      statuses: status,
      window: window && { ...window, etas: tripReach(p).kind === "all" && showsListedStops(p) },
      customerId,
      facilityId,
      tag,
      q,
      pickupFrom,
      pickupTo,
      carrier,
      ...placeOf({ cursor, sort, order }),
    });
    const { items, ...more } = page(rows, limit, (row) => orderedCursor(row.id, order));
    const suggested = await suggestions(p, items);
    return c.json(
      { items: items.map((row) => presentLoad(p, row, suggested.get(row.id)) as LoadBody), ...more },
      200,
    );
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const allowed =
      id !== null && (loadReach(p).kind === "all" || canReadLoad(p, await loadOwners(deps.db, id)));
    const row = id && allowed ? await findLoad(deps.db, id) : undefined;
    if (!row) throw noSuchLoad();
    const expenses = await expensesOf(deps.db, p, { loadId: row.id });
    const suggested = (await suggestions(p, [row])).get(row.id);
    return c.json({ ...(presentLoad(p, row, suggested) as LoadBody), ...expenses }, 200);
  });

  app.openapi(mapRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findLoad(deps.db, id) : undefined;
    if (!row) throw noSuchLoad();
    const legs = (await loadRoutesOf(deps.db, [row.id], { lines: true })).get(row.id) ?? [];
    const stops = row.stops.map((s) => ({
      id: s.id,
      arrivedAt: s.trip?.actualArrival ?? null,
      departedAt: s.trip?.actualDeparture ?? null,
    }));
    // Being driven only when one trip makes both ends of the leg: freight
    // waiting for its next trip, or a stop the trip skips, is not.
    const next = row.status === "cancelled" ? null : currentLeg(legs, stops, null);
    const place = next ? row.stops.findIndex((s) => s.id === legs[next.at]?.stopId) : -1;
    const tripId = row.stops[place]?.trip?.tripId;
    const current = tripId !== undefined && row.stops[place - 1]?.trip?.tripId === tripId ? next : null;
    const truckId =
      current && tripId && canReadPositions(p)
        ? ((await ownersOfTripId(deps.db, tripId))?.truckId ?? null)
        : null;
    return c.json(
      routeView({
        provider: await routesBy(deps),
        legs,
        stops,
        current,
        fix: await lastFix(deps.db, truckId),
        asked: loadStillAsked(row),
      }),
      200,
    );
  });

  app.openapi(createLoadRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.loadsWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/loads",
      async (tx, current) => {
        if (input.rateItems) assertStillHolds(current, SCOPE.ratesWrite, c.get("scopePrefix"));
        const row = await createLoad(tx, current, input);
        return { status: 201, body: await afterWrite(tx, current, row) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return c.json(body as LoadBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await write(c, SCOPE.loadsWrite, "PATCH", loadPath(c, id), async (tx, current) => {
      if (patch.rateItems) assertStillHolds(current, SCOPE.ratesWrite, c.get("scopePrefix"));
      return id === null ? undefined : updateLoad(tx, current, id, patch);
    });
    return c.json(body, 200);
  });

  app.openapi(updateStopRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const stopId = idOf(params.stopId);
    const edit = c.req.valid("json");
    const path = id === null || stopId === null ? c.req.path : `/v1/loads/${id}/stops/${stopId}`;
    const body = await write(c, SCOPE.loadsWrite, "PATCH", path, async (tx, current) =>
      id === null || stopId === null ? undefined : updateStop(tx, current, id, stopId, edit),
    );
    return c.json(body, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, SCOPE.loadsDelete);
    await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "DELETE",
      loadPath(c, id),
      async (tx, current) => {
        if (id === null || !(await deleteLoad(tx, current, id))) throw noSuchLoad();
        return { status: 204, body: {} };
      },
      authority.config,
      authority.current,
    );
    return c.body(null, 204);
  });

  app.openapi(cancelRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const input = c.req.valid("json");
    const body = await write(c, SCOPE.loadsCancel, "PUT", loadPath(c, id, "/cancellation"), (tx, current) =>
      id === null ? Promise.resolve(undefined) : cancelLoad(tx, current, id, input),
    );
    return c.json(body, 200);
  });

  app.openapi(reinstateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const body = await write(
      c,
      SCOPE.loadsCancel,
      "DELETE",
      loadPath(c, id, "/cancellation"),
      (tx, current) =>
        id === null
          ? Promise.resolve(undefined)
          : reinstateLoad(tx, current, id, () =>
              assertStillHolds(current, SCOPE.ratesWrite, c.get("scopePrefix")),
            ),
    );
    return c.json(body, 200);
  });
}
