import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { assertStillHolds } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { inReach, reachFilter, reachOf } from "../core/auth/reach.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import {
  ACTUAL_SOURCES,
  APPOINTMENT_KINDS,
  CANCEL_REASONS,
  CONFIRMED_VIA,
  MILES_SOURCES,
  PAY_METHODS,
  PAY_RATE_FIELDS,
  SERVICE_TYPES,
  TRIP_STATUSES,
  TRIP_STOP_KINDS,
  trip,
} from "../db/schema/index.js";
import { ExpenseSummary, expensesOf } from "../expenses/summary.js";
import { FACILITY_ISSUES, FACILITY_ISSUES_ARE } from "../facilities/hours.js";
import { ShownHours } from "../facilities/routes.js";
import { featureOn } from "../features/store.js";
import {
  authorityFor,
  caller,
  IDEMPOTENT,
  idField,
  idOf,
  keyResponses,
  optionalLine,
} from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { hoursWarnings } from "../hos/trip.js";
import { multiLine, problemResponse, singleLine, timeZone } from "../http/fields.js";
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
import { APPOINTMENT_FORMAT } from "../loads/time.js";
import { PayRatesPatchSchema, PayRatesSchema } from "../pay/rates.js";
import { classifyRoute } from "../policy/credentials.js";
import { readsAllHours } from "../policy/hos.js";
import { canReadPositions, canReadTruckOnTrip } from "../policy/positions.js";
import { canReadTripRoute, presentTripRoute } from "../policy/route.js";
import { checkStopWrite, stopWriteRefusal } from "../policy/stopWrite.js";
import { canReadTrip, ownersOfTrip, presentTrip, showsListedStops, tripReach } from "../policy/trips.js";
import { latestOnTrip } from "../positions/store.js";
import { routesBy } from "../routing/demo.js";
import { fillsMiles } from "../routing/fill.js";
import { lastFix, Route } from "../routing/http.js";
import { askSoon } from "../routing/job.js";
import {
  LEG_ISSUES,
  MILES_REVIEWS,
  type ReviewedSuggestion,
  type RoutedLeg,
  suggestionOf,
  whileStoodIn,
} from "../routing/legs.js";
import { currentLeg, routeView } from "../routing/route.js";
import type { RouteProvider } from "../routing/router.js";
import { routesOf, stillAsked, tripFieldsOf } from "../routing/store.js";
import { originsOf } from "./origin.js";
import { PLAN_CHANGES, TO_CONFIRM } from "./planChanges.js";
import { confirmPlan, driverStandings } from "./plans.js";
import {
  cancelTrip,
  completeTrip,
  correctTripPay,
  createTrip,
  deleteTrip,
  dispatchTrip,
  fillTripMiles,
  findTrip,
  listTrips,
  lockTrip,
  reinstateTrip,
  reopenTrip,
  type TripRecord,
  type TripRow,
  undispatchTrip,
  updateTrip,
  updateTripStop,
} from "./store.js";

// Trips over HTTP: list, read, create, change and delete; change one stop in
// place (its plan, ETA, actual times, or skipping it); dispatch and
// undispatch; cancel and reinstate; complete and reopen. Every PATCH changes
// only the fields it names (issue #20).

const at = z
  .string()
  .nullable()
  .openapi({ description: "Local time in the stop's time zone, with its offset" });

const StopFacility = z
  .object({
    id: z.string(),
    name: z.string(),
    city: z.string(),
    state: z.string(),
    address: z.object({
      line1: z.string(),
      line2: z.string().nullable(),
      city: z.string(),
      state: z.string(),
      postalCode: z.string().nullable(),
      country: z.string().openapi({ description: "ISO 3166-1 alpha-2" }),
    }),
    lat: z.number().nullable().openapi({
      description: "The facility's coordinates, else the centre of its drawn geofence; null: not known yet",
    }),
    lng: z.number().nullable(),
    driverInstructions: z.string().nullable().openapi({
      description: "The facility's instructions for drivers: gate, dock, check-in",
    }),
    contacts: z
      .array(z.object({ name: z.string().nullable(), role: z.string().nullable(), phone: z.string() }))
      .openapi({ description: "The facility's contacts marked forDrivers" }),
  })
  .openapi("TripStopFacility");

const TripStop = z
  .object({
    id: z.string().openapi({ description: "Stable through every edit of the stop" }),
    position: z.number().int().openapi({ description: "1 is the first stop" }),
    type: z.enum(["pickup", "delivery", ...TRIP_STOP_KINDS]).openapi({
      description: "pickup or delivery for a load's stop; otherwise the trip stop's own kind",
    }),
    name: z
      .string()
      .openapi({ description: "The label, else the load stop's label, else the facility's name" }),
    label: z.string().nullable(),
    facility: StopFacility,
    timezone: z.string(),
    appointmentKind: z
      .enum(APPOINTMENT_KINDS)
      .nullable()
      .openapi({
        description:
          "For a load's stop. appointment: a booked time or window. fcfs: first come, first served in the window. " +
          "to_schedule: not booked yet",
      }),
    serviceType: z.enum(SERVICE_TYPES).nullable().openapi({
      description: "For a load's stop, how the freight is handled; null: not known",
    }),
    reference: z
      .string()
      .nullable()
      .openapi({
        description:
          "The load stop's pickup or delivery number, to give at the gate. Without loads:read, null on a stop " +
          "skipped and on a cancelled trip: the freight may be another's by then",
      }),
    appointmentStart: at.openapi({
      description: "The load stop's appointment, or the trip stop's planned time",
    }),
    appointmentEnd: at,
    unscheduled: z.boolean().openapi({
      description: "A load's stop whose appointment is still to be scheduled (no times yet)",
    }),
    load: z
      .object({
        id: z.string(),
        loadNumber: z.string(),
        specialInstructions: z.string().nullable(),
        hazmat: z.boolean().openapi({ description: "Placarded hazardous materials" }),
      })
      .nullable()
      .openapi({ description: "The load this stop serves; null for a stop of the trip's own" }),
    loadStop: z
      .object({
        id: z.string(),
        reference: z.string().nullable(),
        label: z.string().nullable(),
        notes: z.string().nullable(),
      })
      .nullable()
      .openapi({ description: "The planned load stop's details. With loads:read only; null otherwise." }),
    notes: z.string().nullable(),
    eta: at,
    actualArrival: at,
    actualDeparture: at,
    skipped: z.boolean(),
    lateMinutes: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "Minutes the arrival came after the appointment (its window's end); 0 on time, which is up to the stop's arrivalGrace " +
          "after it; null when either is missing, or the arrival is the very moment of the departure, as on many stops " +
          "moved from v2 where only that was known",
      }),
    dwellMinutes: z.number().int().nullable().openapi({ description: "From arrival to departure" }),
    arrivalSource: z.enum(ACTUAL_SOURCES).nullable().openapi({
      description: "Who set actualArrival: a person (manual) or the facility's geofence; null without one",
    }),
    departureSource: z
      .enum(ACTUAL_SOURCES)
      .nullable()
      .openapi({ description: "As arrivalSource, for actualDeparture" }),
    geofencePaused: z.boolean().openapi({
      description:
        "The geofence leaves this stop's times alone. Set when a person clears an actual time; stops:write turns it back off.",
    }),
    runningLateMinutes: z.number().int().nullable().openapi({
      description:
        "Not reached yet and the ETA is past the end of the appointment window (or the set time) by this many minutes; null otherwise, and while it is within the stop's arrivalGrace",
    }),
    arrivalGrace: z
      .object({ minutes: z.number().int(), source: z.enum(["stop", "load", "customer"]).nullable() })
      .nullable()
      .openapi({
        description:
          "How many minutes after the appointment a truck is still not late, and whose grace that is (source null: " +
          "nobody set one). Set on the load, its stop or the customer. With loads:read only; null otherwise.",
      }),
    etaOpensAt: at.openapi({
      description:
        "Not reached yet, and the facility's hours have it closed at the ETA: when it next opens. Null when it is " +
        "open then, the ETA makes the appointment, or its hours are not known",
    }),
    facilityHours: ShownHours.nullable().openapi({
      description: "When the facility is open, in its own time zone; null: not known",
    }),
    appointmentRequired: z.boolean().nullable().openapi({
      description: "The facility takes trucks by appointment only; null: not known",
    }),
    facilityIssues: z.array(z.enum(FACILITY_ISSUES)).openapi({ description: FACILITY_ISSUES_ARE }),
  })
  .openapi("TripStop");

const Rate = z.object({
  value: z
    .union([z.number(), z.enum(PAY_METHODS)])
    .nullable()
    .openapi({
      description: "A number, or for payMethod the method's name",
    }),
  source: z
    .enum(["trip_driver", "trip", DRIVER_KIND, "plan", "terminal"])
    .nullable()
    .openapi({
      description:
        "Where the rate comes from: trip_driver, set for this driver on this trip; trip, the trip's own; else the " +
        "driver's, else their pay plan's (their terminal's in a company with no pay plans, or on a trip sent before it had them). Null: not set",
    }),
});
const PercentLoad = z
  .object({
    loadId: z.string(),
    loadNumber: z.string(),
    source: z.enum(["invoice", "load"]).openapi({
      description: "The load's live invoice lines, or its own revenue lines before it is invoiced",
    }),
    share: z.number().nullable().openapi({
      description:
        "This trip's share of the load: 1 when it alone carries it, else by loaded miles among the live trips carrying it (null while one has none). A trip cancelled as a TONU takes the load's TONU lines wholly",
    }),
  })
  .openapi("TripPercentLoad");
const LoadRevenue = PercentLoad.extend({
  revenue: z
    .number()
    .openapi({ description: "Linehaul, stop-off and (on a TONU) TONU revenue, times the share" }),
  fuelSurcharge: z.number().openapi({ description: "Fuel surcharge, times the share" }),
  accessorial: z.number().openapi({
    description: "Detention, layover, accessorial and other revenue (never lumper), times the share",
  }),
}).openapi("TripLoadRevenue");
const DriverPay = z
  .object({
    driverId: z.string(),
    payPlan: z.object({ id: z.string(), name: z.string() }).nullable().openapi({
      description:
        "The pay plan the driver is on, or was on when the trip was sent. Null: none, in a company with no pay plans",
    }),
    method: z.enum(PAY_METHODS).openapi({ description: "The pay method in force: payMethod, else per_mile" }),
    wagePercent: z
      .number()
      .nullable()
      .openapi({
        description:
          "Per diem beside a lower rate: the percent of these rates that miles, revenue, hours or the flat amount " +
          "pay on this trip, set when it was dispatched. Null: all of them",
      }),
    rates: z.object(Object.fromEntries(PAY_RATE_FIELDS.map((f) => [f, Rate]))),
    loaded: z.object({ miles: z.number().nullable(), amount: z.number().nullable() }).openapi({
      description: "Amount 0 on a cancelled trip (it moved no freight) and unless paid per mile",
    }),
    deadhead: z.object({ miles: z.number().nullable(), amount: z.number().nullable() }),
    extraStops: z.object({ count: z.number().int(), amount: z.number().nullable() }),
    detention: z.object({ minutes: z.number().int().nullable(), amount: z.number().nullable() }).openapi({
      description:
        "At pickups, deliveries, relays and empty moves: from the later of arrival and appointment start to " +
        "departure, beyond the free dwell time",
    }),
    tonu: z.object({ amount: z.number().nullable() }).openapi({
      description: "The tonuPay rate on a trip cancelled as a TONU, else 0; never under percent pay",
    }),
    percent: z.object({ loads: z.array(PercentLoad), amount: z.number().nullable() }).openapi({
      description: "Percent pay: each load's revenue this trip shares; amount 0 unless paid by percent",
    }),
    hourly: z
      .object({
        hours: z.number().nullable(),
        hoursFrom: z.enum(["entered", "trip_times"]).nullable().openapi({
          description: "Hours entered on the trip (paidHours), or the first arrival to the last departure",
        }),
        amount: z.number().nullable(),
      })
      .openapi({ description: "Hourly pay; amount 0 unless paid by the hour" }),
    flat: z
      .object({ amount: z.number().nullable() })
      .openapi({ description: "flatPerTrip on a trip that ran; 0 unless paid flat" }),
    total: z.number().nullable().openapi({ description: "Null while a rate it needs is not set" }),
  })
  .openapi("TripDriverPay");

const SuggestedMiles = z
  .object({
    loaded: z.number().nullable().openapi({
      description: "With freight aboard. Null while a leg that counts toward it is not known",
    }),
    deadhead: z
      .number()
      .nullable()
      .openapi({
        description:
          "With none aboard: from where the trip before ended to the first stop, and between or after loads. Null while " +
          "one of those legs is not known",
      }),
    status: z.enum(["ready", "pending", "incomplete"]).openapi({
      description:
        "ready: both are known. pending: the routing service has yet to answer for a leg; read the trip again " +
        "shortly. incomplete: a leg can't be routed (issues)",
    }),
    issues: z.array(z.enum(LEG_ISSUES)).openapi({
      description:
        "no_previous_trip: where the truck comes from is not known, so neither is deadhead; name the trip this " +
        "one follows. no_coordinates: a facility has none. no_route: no truck route joins two stops",
    }),
    legs: z
      .array(z.object({ stopId: z.string(), miles: z.number().nullable(), loaded: z.boolean() }))
      .openapi({ description: "The drive to each stop not skipped, in order" }),
    review: z
      .enum(MILES_REVIEWS)
      .nullable()
      .openapi({
        description:
          "Why a person should look at the trip's miles: while it is open; completed, only at a number it still " +
          "lacks; cancelled after dispatch, only at its deadhead, which is paid once entered. incomplete: a number is missing and the route can't " +
          "give it (issues). differs: entered miles are over 5 miles and 10% away from the route's (20% where the built-in map gave a leg). empty: the " +
          "route gives a number that is not filled in (it is the built-in map's, MILES_FILL is suggest, or the trip was delivered before " +
          "miles were filled in). Null when there is nothing to do",
      }),
  })
  .openapi("TripSuggestedMiles");

const PlanValue = z
  .object({
    text: z
      .string()
      .nullable()
      .openapi({
        description:
          "A place, name, number or note (cut at 1000 characters), unit numbers, a type's name, yes or no for hazmat, " +
          "stop names a line each for stop_order; null for an appointment",
      }),
    start: at,
    end: at,
    timezone: z.string().nullable().openapi({
      description:
        "The stop's IANA time zone on this side of an appointment, or of a stop added or removed, even with no time booked; null for the rest",
    }),
    appointmentKind: z.enum(APPOINTMENT_KINDS).nullable(),
  })
  .openapi("TripChangeValue");
const PlanChange = z
  .object({
    what: z.enum(PLAN_CHANGES),
    stopId: z.string().nullable(),
    stopName: z.string().nullable(),
    stopType: z
      .enum(["pickup", "delivery", ...TRIP_STOP_KINDS])
      .nullable()
      .openapi({
        description:
          "The stop's type now, or for a removed stop when it was removed; null: not about one stop",
      }),
    was: PlanValue.nullable().openapi({ description: "Null: there was nothing" }),
    now: PlanValue.nullable().openapi({ description: "Null: there is nothing now" }),
  })
  .openapi("TripChange");
export const toConfirmShape = {
  what: z.enum(TO_CONFIRM).openapi({
    description:
      "changed: see changes. taken_back: undispatched. cancelled, tonu. reassigned: the trip went to another driver",
  }),
  since: z.string().datetime().openapi({ description: "Since when the driver has not said they know" }),
  changes: z.array(PlanChange).openapi({
    description:
      "For changed: old beside new, from the version the driver knows to now, so a change taken back is not here. " +
      "A stop already left is not either. Empty for the rest",
  }),
};
const Confirmation = z
  .object({
    driver: z.object({ id: z.string(), name: z.string() }),
    onTrip: z.boolean().openapi({ description: "False: taken off the trip and has not said they know" }),
    waiting: z
      .object(toConfirmShape)
      .nullable()
      .openapi("TripWaiting", { description: "What the driver has still to confirm; null: nothing" }),
    confirmed: z
      .object({
        version: z.number().int(),
        at: z.string().datetime(),
        via: z.enum(CONFIRMED_VIA).openapi({
          description: "app: their own sign-in. tablet: the truck's. office: told some other way",
        }),
      })
      .nullable()
      .openapi({ description: "Their last confirmation; null: none yet" }),
  })
  .openapi("TripConfirmation");

const Trip = z
  .object({
    id: z.string(),
    tripNumber: z.string(),
    status: z.enum(TRIP_STATUSES),
    truck: z.object({ id: z.string(), unitNumber: z.string() }).nullable(),
    drivers: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .openapi({ description: "The driver, then a team's second" }),
    trailers: z
      .array(z.object({ id: z.string(), unitNumber: z.string() }))
      .openapi({ description: "Front to back" }),
    trailersFollowTruck: z.boolean().openapi({
      description:
        "The trailers are whatever the truck pulls, not ones picked for the trip: until it is dispatched they " +
        "change when the truck's do, and after that when its driver hooks or drops one. false: picked, and a " +
        "picked trailer stays on the trip until it is hooked or another is hooked in its place",
    }),
    previousTripId: z
      .string()
      .nullable()
      .openapi({ description: "The trip this one follows in the truck's run" }),
    origin: z
      .object({
        tripId: z.string().nullable().openapi({
          description: "To open that trip; null when the caller may not (previousTripId still has its id)",
        }),
        tripNumber: z.string().nullable().openapi({ description: "As tripId" }),
        facility: z.object({
          id: z
            .string()
            .nullable()
            .openapi({
              description:
                "Given to a caller who may read that trip's stops or facilities, or when this trip stops there too; null " +
                "otherwise, so never one of this trip's stops",
            }),
          name: z.string(),
          city: z.string(),
          state: z.string(),
        }),
        timezone: z.string(),
        departedAt: at.openapi({
          description: "When the truck left there, in its time zone; null: not yet, or not recorded",
        }),
      })
      .nullable()
      .optional()
      .openapi({
        description:
          "Where the trip starts: the last stop, not skipped, of the trip it follows. The deadhead to the first " +
          "stop is from there. Null when it follows none, or one that was cancelled or has no stop. Shown with " +
          "the stops.",
      }),
    loadedMiles: z
      .number()
      .nullable()
      .openapi({
        description:
          "What pay and reports count. Entered by a person, or filled in from the truck route " +
          "(loadedMilesSource) and kept in step with the stops until the trip is completed. A cancelled trip " +
          "keeps only entered miles",
      }),
    deadheadMiles: z.number().nullable().openapi({ description: "Like loadedMiles" }),
    loadedMilesSource: z
      .enum(MILES_SOURCES)
      .nullable()
      .openapi({
        description:
          "entered: a person's number, never changed by the server. calculated: the truck route's. Null with no " +
          "miles. PATCH loadedMiles with null to go back to the calculated number",
      }),
    deadheadMilesSource: z.enum(MILES_SOURCES).nullable().openapi({ description: "Like loadedMilesSource" }),
    suggestedMiles: SuggestedMiles.nullable()
      .optional()
      .openapi({
        description:
          "Road miles from the server's routing service or its built-in map, worked out from the stops each time the " +
          "trip is read. A routing service's fill in loadedMiles and deadheadMiles where nobody entered them, and " +
          "the built-in map's only if the company says so (MILES_FILL). Null with fewer than two stops, when the " +
          "server has routing off, and on a trip closed before " +
          "they were known. With trips:read only.",
      }),
    notes: z.string().nullable().openapi({ description: "For the driver" }),
    internalNotes: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: "For the office. With trips:read only." }),
    payRates: PayRatesSchema.optional().openapi({
      description:
        "The trip's own rates; one not set is the driver's, then their pay plan's. With pay:read only.",
    }),
    driverRates: z
      .array(z.object({ driverId: z.string(), payRates: PayRatesSchema }))
      .optional()
      .openapi({
        description:
          "Per driver on the trip, the rates set for that driver on this trip alone: they win over payRates. " +
          "With pay:read only.",
      }),
    pay: z
      .array(DriverPay)
      .optional()
      .openapi({ description: "Each driver's pay for the trip. With pay:read only." }),
    loadRevenue: z.array(LoadRevenue).optional().openapi({
      description:
        "The revenue of each load the trip carries, its share of it: what percent pay is worked from. With rates:read only.",
    }),
    stops: z.array(TripStop).optional().openapi({
      description: "In order. With stops:read, or stops:read:self on the caller's own trip.",
    }),
    dispatch: z.object({ dispatchedAt: z.string().datetime(), dispatchedBy: z.string() }).nullable(),
    startedAt: z.string().datetime().nullable().openapi({ description: "When the freight came aboard" }),
    deliveredAt: z.string().datetime().nullable().openapi({ description: "The last stop's departure" }),
    unscheduledStops: z
      .number()
      .int()
      .openapi({
        description:
          "Stops not skipped whose appointment is still to be scheduled: a warning for the office. Dispatch is " +
          "refused while the first stop is one (409 stop-unscheduled).",
      }),
    completion: z.object({ completedAt: z.string().datetime(), completedBy: z.string() }).nullable(),
    cancellation: z
      .object({
        reason: z.enum(CANCEL_REASONS),
        note: z.string().nullable(),
        cancelledAt: z.string().datetime(),
        cancelledBy: z.string(),
      })
      .nullable(),
    planVersion: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "The number of what the crew is told now (stops, appointments, instructions, equipment, notes): 1 at " +
          "dispatch, one more each time it differs. What a driver confirms (me.confirmTrip). Null: never " +
          "dispatched, or already under way when the server began to count",
      }),
    confirmations: z.array(Confirmation).optional().openapi({
      description: "Which drivers know of the trip's changes. With trips:read and stops:read only",
    }),
    createdBy: z.string(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    expenses: ExpenseSummary.optional(),
  })
  .openapi("Trip");

const timeIn = z
  .string()
  .max(40)
  .openapi({ description: `A local time in the stop's time zone, or with an offset: ${APPOINTMENT_FORMAT}` });

const stopPlanFields = {
  kind: z.enum(TRIP_STOP_KINDS).openapi({ description: "For a stop of the trip's own" }),
  facilityId: idField.openapi({
    description: "For a stop of the trip's own; a newly named one must be active",
  }),
  timezone: timeZone.openapi({
    description: "Left out: the facility's when it is new to the stop, else the stop's own",
  }),
  appointmentStart: timeIn.nullable(),
  appointmentEnd: timeIn.nullable(),
  label: optionalLine(100).openapi({ description: "Shown to the driver in place of the facility's name" }),
  notes: multiLine(10_000).nullable().openapi({ description: "For the driver" }),
};

const StopEntry = z
  .object({
    id: idField.optional().openapi({
      description: "An existing stop of this trip: only the fields given change. Left out: a new stop.",
    }),
    loadStopId: idField.optional().openapi({
      description:
        "A load's planned stop: its facility, appointment and type come from the load. Not on a cancelled or " +
        "invoiced load (409), nor one another trip not cancelled carries (409 load-stop-on-trip).",
    }),
    kind: stopPlanFields.kind.optional(),
    facilityId: stopPlanFields.facilityId.optional(),
    timezone: stopPlanFields.timezone.optional(),
    appointmentStart: stopPlanFields.appointmentStart.optional(),
    appointmentEnd: stopPlanFields.appointmentEnd.optional(),
    label: stopPlanFields.label.optional(),
    notes: stopPlanFields.notes.optional(),
  })
  .strict()
  .openapi("TripStopEntry");

const StopPatch = z
  .object({
    kind: stopPlanFields.kind.optional(),
    facilityId: stopPlanFields.facilityId.optional(),
    timezone: stopPlanFields.timezone.optional(),
    appointmentStart: stopPlanFields.appointmentStart.optional(),
    appointmentEnd: stopPlanFields.appointmentEnd.optional(),
    label: stopPlanFields.label.optional(),
    notes: stopPlanFields.notes.optional(),
    eta: timeIn.nullable().optional(),
    actualArrival: timeIn.nullable().optional().openapi({
      description:
        "Waits for every earlier stop to be departed or skipped (409 stop-order); not in the future",
    }),
    actualDeparture: timeIn.nullable().optional().openapi({ description: "Needs an arrival, not after it" }),
    skipped: z.boolean().optional().openapi({ description: "Passed by on purpose; only a stop not reached" }),
    geofencePaused: z.boolean().optional().openapi({
      description:
        "false lets the facility geofence fill this stop's empty times again; true keeps it off. Needs stops:write",
    }),
  })
  .strict()
  .openapi("TripStopPatch");

const miles = z
  .number()
  .min(0)
  .max(9_999_999)
  .refine((n) => Math.abs(Math.round(n * 10) - n * 10) < 1e-6, "at most one decimal place")
  .nullable();

const tripFields = {
  tripNumber: singleLine(64).openapi({ description: "Unique, ignoring case (409 trip-number-taken)" }),
  truckId: idField.nullable().openapi({
    description:
      "An active truck. Newly named on a trip with no driver (or no trailers), it brings the drivers seated " +
      "in it (and the trailers hooked to it) unless those are given too.",
  }),
  driverId: idField.nullable(),
  coDriverId: idField.nullable().openapi({ description: "A team's second driver" }),
  trailerIds: z.array(idField).max(3).openapi({ description: "Front to back; the whole list" }),
  trailersFollowTruck: z.boolean().openapi({
    description:
      "true: the trailers are the truck's, now and as they change until dispatch (leave trailerIds out). " +
      "false: keep the trailers as they are, whatever the truck pulls. Left out: true when a new truck brings them, or trailerIds given " +
      "with a new truck are just what it pulls; false when trailerIds names others",
  }),
  previousTripId: idField.nullable().openapi({
    description: "The trip this one follows; its delivery dispatches this one when the truck or driver match",
  }),
  loadedMiles: miles,
  deadheadMiles: miles,
  notes: multiLine(10_000).nullable(),
  internalNotes: multiLine(10_000).nullable(),
  stops: z
    .array(StopEntry)
    .max(60)
    .openapi({
      description:
        "The whole list of stops, in order: an entry with an id edits that stop, one without is a new stop, a " +
        "stop left out is removed. Stops up to the last one reached stay first, in their order (409 stop-order). " +
        "Needs stops:write as well.",
    }),
};

const CreateBody = z
  .object({
    tripNumber: tripFields.tripNumber.optional().openapi({ description: "Left out: the next TR-<year>-<n>" }),
    truckId: tripFields.truckId.optional(),
    driverId: tripFields.driverId.optional(),
    coDriverId: tripFields.coDriverId.optional(),
    trailerIds: tripFields.trailerIds.optional(),
    trailersFollowTruck: tripFields.trailersFollowTruck.optional(),
    previousTripId: tripFields.previousTripId.optional(),
    loadedMiles: tripFields.loadedMiles.optional(),
    deadheadMiles: tripFields.deadheadMiles.optional(),
    notes: tripFields.notes.optional(),
    internalNotes: tripFields.internalNotes.optional(),
    payRates: PayRatesPatchSchema.optional().openapi({ description: "Needs pay:write as well" }),
    stops: tripFields.stops.optional(),
  })
  .strict()
  .openapi("TripCreate");

const paidHours = z
  .array(
    z
      .object({
        driverId: z.string().uuid(),
        hours: z
          .number()
          .min(0)
          .max(744)
          .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, "at most two decimal places")
          .nullable()
          .openapi({ description: "null clears the entry: the trip's own times count again" }),
      })
      .strict(),
  )
  .max(2);
const driverRates = z
  .array(z.object({ driverId: z.string().uuid(), payRates: PayRatesPatchSchema }).strict())
  .max(2);

// Written out, not CreateBody.extend(): that is published as an allOf of two
// closed objects, which a strict reader of openapi.json can never satisfy.
const PatchBody = z
  .object({
    ...CreateBody.shape,
    tripNumber: tripFields.tripNumber.optional(),
    driverRates: driverRates.optional().openapi({
      description:
        "Rates for one driver of the trip, over payRates; only those given change, null clears one. Needs " +
        "pay:write as well",
    }),
    paidHours: paidHours.optional().openapi({
      description:
        "Hours a driver on the trip is paid for under hourly pay, in place of the first arrival to the last " +
        "departure. Needs pay:write as well",
    }),
  })
  .strict()
  .openapi("TripPatch");

const payFields = {
  loadedMiles: tripFields.loadedMiles.optional(),
  deadheadMiles: tripFields.deadheadMiles.optional(),
  payRates: PayRatesPatchSchema.optional(),
  driverRates: driverRates.optional().openapi({
    description: "Rates for one driver of the trip, over payRates",
  }),
  paidHours: paidHours.optional().openapi({ description: "Hours a driver is paid for under hourly pay" }),
};
const PayBody = z
  .object({
    ...payFields,
    was: z
      .object(payFields)
      .strict()
      .openapi("TripPayRead", {
        description:
          "Each value being changed, as the caller last read it: loadedMiles, deadheadMiles, payRates and " +
          "driverRates as the trip shows them, and hours from pay[].hourly when hoursFrom is entered, else null",
      }),
  })
  .strict()
  .openapi("TripPayCorrection");

const CancelBody = z
  .object({
    reason: z.enum(CANCEL_REASONS).openapi({
      description:
        "tonu: the truck was dispatched and released unused. The load is not cancelled with the trip.",
    }),
    note: multiLine(2_000).nullable().optional().openapi({ description: "Needed for reason other" }),
    releasedAt: timeIn.optional().openapi({
      description: "For a TONU: when the truck left the stop it was waiting at; now when left out",
    }),
  })
  .strict()
  .refine((b) => b.reason !== "other" || (b.note ?? null) !== null, {
    message: "reason other needs a note",
    path: ["note"],
  })
  .openapi("TripCancellation");

const ListQuery = listParamsSchema
  .extend({
    status: statusesParam(TRIP_STATUSES),
    driverId: idField.optional(),
    truckId: idField.optional(),
    loadId: idField.optional().openapi({ description: "Only trips with a stop on this load" }),
    fleetId: idField.optional().openapi({
      description: "Only trips whose truck or a driver is in this fleet now",
    }),
    ...windowParams("trips"),
    q: singleLine(200)
      .optional()
      .openapi({
        description:
          "Text found anywhere, ignoring case, in the trip number, the truck's or a trailer's unit number or a " +
          "driver's name and, for a caller shown the trips' stops, a load's number or a stop's name, facility, or " +
          "city and state (such as Dallas, TX)",
      }),
    order: orderParam,
    sort: sortParam(["tripNumber", "start", "end"]),
  })
  .refine(windowInOrder, WINDOW_ORDER);
export const planVersion = z
  .number()
  .int()
  .min(1)
  .max(2_147_483_647)
  .openapi({ description: "The planVersion, or the version of the trip change, that the driver was shown" });
const TripId = z.object({ id: z.string() });
const StopId = z.object({ id: z.string(), stopId: z.string() });

const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const missing = problemResponse("No such trip (not-found)");
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const tripAnswer = (description: string) => ({ description, content: json(Trip) });

const writeConflicts =
  "A truck, driver, trailer or facility missing or archived (asset-unavailable, driver-unavailable, " +
  "facility-unavailable), the number taken (trip-number-taken), a previous trip that loops or is cancelled " +
  "(trip-chain), a load stop on a cancelled or invoiced load or on another trip (load-cancelled, load-invoiced, " +
  "load-stop-on-trip), a reached stop moved (stop-order), a closed trip (trip-state), equipment on another " +
  "moving trip (on-another-trip), stops changed so that papers behind a live invoice no longer count (document-in-use), or idempotency-in-progress";

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trips",
    tags: ["trips"],
    operationId: "trips.list",
    summary: "List trips, oldest first unless asked",
    description:
      "With trips:read:self, only the caller's own trips (as a driver, or a truck device's truck). from and to " +
      "keep the trips whose span meets that window. The span runs from the earliest to the latest time of the " +
      "stops not skipped: a stop reached counts from its arrival to its departure, one not reached yet from the " +
      "earlier to the later of its ETA and appointment. A trip dispatched and not yet delivered always " +
      "takes in now, and a trip with no times never matches.",
    middleware: [requireScope(SCOPE.tripsRead, SCOPE.tripsReadSelf)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Trips",
        content: json(sortedPageSchema(Trip)),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
      403: problemResponse(
        "from, to or a sort by start or end without being shown the stops of the trips listed (insufficient_scope " +
          "naming stops:read): which trips match, or their order, would tell the stops' times",
      ),
    },
  }),
  scoped(SCOPE.tripsRead, SCOPE.tripsReadSelf),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trips/{id}",
    tags: ["trips"],
    operationId: "trips.get",
    summary: "Read one trip",
    middleware: [requireScope(SCOPE.tripsRead, SCOPE.tripsReadSelf)],
    request: { params: TripId },
    responses: { 200: tripAnswer("The trip"), 404: missing },
  }),
  scoped(SCOPE.tripsRead, SCOPE.tripsReadSelf),
);

const stopsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trips/{id}/stops",
    tags: ["trips"],
    operationId: "trips.stops",
    summary: "Read a trip's stops",
    description:
      "The stops alone, in order, as a trip shows them: with stops:read for any trip, or stops:read:self for " +
      "the caller's own.",
    middleware: [requireScope(SCOPE.stopsRead, SCOPE.stopsReadSelf)],
    request: { params: TripId },
    responses: {
      200: { description: "The stops", content: json(z.object({ items: z.array(TripStop) })) },
      404: missing,
    },
  }),
  scoped(SCOPE.stopsRead, SCOPE.stopsReadSelf),
);

const mapRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trips/{id}/route",
    tags: ["trips"],
    operationId: "trips.route",
    summary: "Read a trip's route, to draw on a map",
    description:
      "The way a truck drives between the trip's stops, leg by leg, with what is driven apart from what is " +
      "ahead, and a straight line where the road is not known. With stops:read for any trip, or stops:read:self " +
      "for the caller's own. Stops skipped are left out.",
    middleware: [requireScope(SCOPE.stopsRead, SCOPE.stopsReadSelf)],
    request: { params: TripId },
    responses: { 200: { description: "The route", content: json(Route) }, 404: missing },
  }),
  scoped(SCOPE.stopsRead, SCOPE.stopsReadSelf),
);

const createTripRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/trips",
    tags: ["trips"],
    operationId: "trips.create",
    summary: "Create a trip",
    description: `Planned, or assigned once it has a truck and a driver. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.tripsWrite)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: tripAnswer("The new trip"),
      400: problemResponse("An invalid field, time or stop (validation)"),
      403: problemResponse("stops without stops:write, or payRates without pay:write (insufficient_scope)"),
      409: problemResponse(writeConflicts),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.tripsWrite),
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/trips/{id}",
    tags: ["trips"],
    operationId: "trips.update",
    summary: "Change a trip",
    description:
      "Only the fields given change; the chain (previousTripId) changes only when given. A completed or " +
      "cancelled trip takes notes, internalNotes and tripNumber only (409 trip-state); trips.correctPay changes " +
      "its pay. A dispatched trip " +
      "keeps a truck and a driver, and new equipment on it must be in service and free. A patch that changes " +
      `nothing writes nothing. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.tripsWrite)],
    request: { params: TripId, body: { content: json(PatchBody), required: true } },
    responses: {
      200: tripAnswer("The trip as it is now"),
      400: problemResponse("An invalid field, time or stop (validation)"),
      403: problemResponse(
        "stops without stops:write, or payRates, driverRates or paidHours without pay:write (insufficient_scope)",
      ),
      404: missing,
      409: problemResponse(writeConflicts),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.tripsWrite),
);

const payRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/trips/{id}/pay",
    tags: ["trips"],
    operationId: "trips.correctPay",
    summary: "Correct what a completed or cancelled trip pays",
    description:
      "Changes only the values named, and the trip stays closed, its completion or cancellation as it was. was " +
      "carries each of those values as the caller read it: if one is different now, nothing is written (409 " +
      "trip-pay-changed, its fields naming which). A value already as asked is left alone, so the same correction " +
      "can be sent again. Miles and payRates count for every driver, so an approved statement counting any " +
      "driver's pay for the trip refuses them, and so does one that paid a percentage of a load this trip shares when loadedMiles change; driverRates and paidHours are refused only when it counts that " +
      `driver's (409 settled). An open trip is changed with trips.update. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.payWrite)],
    request: { params: TripId, body: { content: json(PayBody), required: true } },
    responses: {
      200: tripAnswer("The trip as it is now, as far as the caller may read it"),
      400: problemResponse(
        "An invalid field, a value was leaves out, or a driver not on the trip (validation)",
      ),
      404: problemResponse("No such trip, or not one the caller may read (not-found)"),
      409: problemResponse(
        "The trip is not closed (trip-state), a value changed since it was read (trip-pay-changed), an approved " +
          "statement counts it (settled), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.payWrite),
);

const updateStopRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/trips/{id}/stops/{stopId}",
    tags: ["trips"],
    operationId: "trips.updateStop",
    summary: "Change one stop: its plan, ETA, actual times, or skip it",
    description:
      "Only the fields given change, on this stop alone. stops:write:self writes eta, actualArrival and " +
      "actualDeparture on the caller's own trips only; anything else needs stops:write. Actual times are " +
      "recorded on a dispatched trip, in order: an arrival waits for every earlier stop to be departed or " +
      "skipped, and a stop with a later stop reached keeps its times (409 stop-order). Departing the first " +
      "pickup puts the trip in transit; departing the last stop delivers it, and then dispatches the one " +
      `assigned trip that follows it with the same truck or driver, when nothing stands in the way. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.stopsWrite, SCOPE.stopsWriteSelf)],
    request: { params: StopId, body: { content: json(StopPatch), required: true } },
    responses: {
      200: tripAnswer("The trip as it is now"),
      400: problemResponse("An invalid field or time (validation)"),
      403: problemResponse("A field stops:write:self does not cover (insufficient_scope)"),
      404: problemResponse("No such trip or stop, or not the caller's trip (not-found)"),
      409: problemResponse(
        "stop-order, trip-state, a delivery of an invoiced load undone (load-invoiced), load-stop-on-trip, or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.stopsWrite, SCOPE.stopsWriteSelf),
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/trips/{id}",
    tags: ["trips"],
    operationId: "trips.delete",
    summary: "Delete a trip that has no history",
    description:
      "For a trip never dispatched. One dispatched is kept (cancel it instead), and so is one another trip " +
      `follows (409 trip-in-use). ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.tripsDelete)],
    request: { params: TripId },
    responses: {
      204: { description: "Deleted" },
      404: missing,
      409: problemResponse(
        "trip-in-use, papers on it that back a live invoice (document-in-use), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.tripsDelete),
);

const action = (
  method: "put" | "delete",
  suffix: string,
  operationId: string,
  summary: string,
  description: string,
  conflicts: string,
  body?: z.ZodTypeAny,
) =>
  classifyRoute(
    createRoute({
      method,
      path: `/v1/trips/{id}/${suffix}`,
      tags: ["trips"],
      operationId,
      summary,
      description: `${description} ${IDEMPOTENT}`,
      middleware: [requireScope(SCOPE.tripsWrite)],
      request: body ? { params: TripId, body: { content: json(body), required: true } } : { params: TripId },
      responses: {
        200: tripAnswer("The trip as it is now"),
        ...(body ? { 400: problemResponse("An invalid field (validation)") } : {}),
        404: missing,
        409: problemResponse(`${conflicts}, or idempotency-in-progress`),
        ...keyResponses,
      },
    }),
    scoped(SCOPE.tripsWrite),
  );

const dispatchRoute = action(
  "put",
  "dispatch",
  "trips.dispatch",
  "Dispatch a trip",
  "An assigned trip with stops goes to its driver. Its truck, drivers and trailers must be active and in " +
    "service and on no other dispatched or moving trip, and its loads not cancelled. A dispatched trip is left as it is. " +
    "A driver's licence or medical card, or the truck's or a trailer's annual inspection or registration, that has " +
    "run out refuses it; one that runs out before the last appointment is named in `warnings` on the answer, as is an appointment the drivers' entered hours can't make.",
  "Not assigned (trip-state), asset-unavailable, driver-unavailable, on-another-trip, load-cancelled, the first " +
    "stop not yet scheduled (stop-unscheduled), a compliance date run out (compliance-expired, with `expired`)",
);
const undispatchRoute = action(
  "delete",
  "dispatch",
  "trips.undispatch",
  "Undispatch a trip",
  "Back to assigned, while no stop has been reached or skipped. A trip not dispatched is left as it is.",
  "A stop reached, or the trip under way or closed (trip-state)",
);
const cancelRoute = action(
  "put",
  "cancellation",
  "trips.cancel",
  "Cancel a trip, or change why",
  "Only before the truck has left any stop (else change the stops); a cancelled trip then takes notes only. " +
    "Reinstating a TONU clears the release, the truck waiting at the stop again. tonu needs a dispatched trip; the stop the truck waits at is departed " +
    "at releasedAt. The loads stay as they are: cancel a load as a TONU on its own.",
  "A stop already left, or tonu on a trip not dispatched (trip-state)",
  CancelBody,
);
const reinstateRoute = action(
  "delete",
  "cancellation",
  "trips.reinstate",
  "Reinstate a cancelled trip",
  "As it was before; a trip that was dispatched must have its equipment free and in service again, and its " +
    "load stops not taken by another trip.",
  "load-stop-on-trip, load-cancelled, asset-unavailable, driver-unavailable, on-another-trip",
);
const completeRoute = action(
  "put",
  "completion",
  "trips.complete",
  "Complete a delivered trip",
  "Closed by the office: its stops and assignment no longer change until it is reopened.",
  "Not delivered (trip-state)",
);
const reopenRoute = action(
  "delete",
  "completion",
  "trips.reopen",
  "Reopen a completed trip",
  "Back to delivered. A trip not completed is left as it is.",
  "",
);

const confirmRoute = classifyRoute(
  createRoute({
    method: "put",
    path: "/v1/trips/{id}/confirmations/{driverId}",
    tags: ["trips"],
    operationId: "trips.confirmFor",
    summary: "Record that a driver knows of a trip's changes",
    description:
      "For a driver told some other way, such as by phone: they are not asked again up to that version. A driver " +
      `confirms for themself with me.confirmTrip. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.tripsWrite)],
    request: {
      params: z.object({ id: z.string(), driverId: z.string() }),
      body: { content: json(z.object({ version: planVersion }).strict()), required: true },
    },
    responses: {
      200: tripAnswer("The trip as it is now"),
      400: problemResponse("A version the trip has not reached (validation)"),
      404: problemResponse("No such trip, or it was never sent to this driver (not-found)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.tripsWrite),
);

const noSuchTrip = () => notFound("Trip not found");
type TripBody = z.infer<typeof Trip>;

export function mountTripRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const write = async (
    c: Context<PrincipalEnv>,
    scope: Scope,
    method: string,
    path: string,
    run: (tx: Tx, current: SignedIn) => Promise<TripRecord | undefined>,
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
        if (!row) throw noSuchTrip();
        // Dispatch alone may add warnings (compliance dates before the last appointment).
        const warnings = (row as TripRecord & { warnings?: string[] }).warnings;
        const shown = await afterWrite(tx, current, row);
        return { status: 200, body: { ...shown, ...(warnings ? { warnings } : {}) } };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return body as TripBody;
  };
  // The numbers a person may have to see to: an open trip's; what a completed
  // one still lacks; and the deadhead of one lately cancelled after dispatch,
  // which is paid, and which only a person knows.
  const reviewed = (row: TripRecord, legs: RoutedLeg[]) => {
    const { loadedMiles, deadheadMiles } = tripFieldsOf(row, legs);
    if (row.cancelledAt !== null) {
      const lately = row.cancelledAt.getTime() > Date.now() - 30 * 86_400_000;
      return row.dispatchedAt !== null && lately ? [deadheadMiles] : [];
    }
    return row.completedAt === null || stillAsked(row) ? [loadedMiles, deadheadMiles] : [];
  };
  // The miles suggested for these trips, by id, for a caller shown them. A
  // trip no longer asked about has them only if they were known.
  const suggestedFrom = (
    p: SignedIn,
    row: TripRecord,
    by: RouteProvider | null,
    legs: RoutedLeg[] = [],
  ): ReviewedSuggestion | null => {
    const s = hasScope(p.scopes, SCOPE.tripsRead) ? suggestionOf(legs) : null;
    if (!s || (s.status === "pending" && !stillAsked(row))) return null;
    return whileStoodIn(s, legs, reviewed(row, legs), {
      provider: by,
      asked: stillAsked(row),
    });
  };
  const suggestions = async (
    p: SignedIn,
    rows: TripRecord[],
  ): Promise<Map<string, ReviewedSuggestion | null>> => {
    if (!deps.config.routing || !hasScope(p.scopes, SCOPE.tripsRead)) return new Map();
    const by = await routesBy(deps);
    const routes = await routesOf(deps.db, rows);
    return new Map(rows.map((row) => [row.id, suggestedFrom(p, row, by, routes.get(row.id))]));
  };
  // Calculated miles kept in step with the trip as it stands in this write.
  // Without a routing service, only a number filled in before is looked at.
  const fillNow = async (tx: Tx, row: TripRow): Promise<TripRecord | undefined> => {
    const calculated = [row.loadedMilesSource, row.deadheadMilesSource].includes("calculated");
    if (!deps.config.routing && !calculated) return undefined;
    return fillTripMiles(tx, row.id, await fillsMiles(tx, await routesBy(deps)));
  };
  // After a write to a trip: its answer, with its miles filled in. A leg
  // nobody has asked about yet is asked for as soon as this commits.
  const afterWrite = async (tx: Tx, p: SignedIn, written: TripRecord) => {
    const row = (await fillNow(tx, written)) ?? written;
    const origin = (await originsOf(tx, [row])).get(row.id);
    const standings = (await driverStandings(tx, [row], { now: new Date() })).get(row.id);
    if (!deps.config.routing) return presentTrip(p, row, { origin, standings });
    const legs = (await routesOf(tx, [row])).get(row.id);
    if (stillAsked(row) && legs?.some((l) => l.why === "waiting")) await askSoon(tx);
    return presentTrip(p, row, {
      origin,
      standings,
      suggested: suggestedFrom(p, row, await routesBy(deps), legs),
    });
  };
  // Where the truck is, as far as the caller is shown it. The office sees its
  // last position; the trip's own drivers and device, one of theirs.
  const fixShown = async (p: SignedIn, row: TripRecord) => {
    if (canReadPositions(p)) return lastFix(deps.db, row.truckId);
    if (!canReadTruckOnTrip(p, row)) return null;
    return (await latestOnTrip(deps.db, row))?.position ?? null;
  };
  // Trips with how their drivers stand, all as of one moment: a version read
  // later than the trip could be confirmed by a driver never shown it.
  const readWithPlans = <L extends { rows: TripRecord[] }>(read: (tx: Tx) => Promise<L>) =>
    deps.db.transaction(
      async (tx) => {
        const listed = await read(tx);
        return { ...listed, standings: await driverStandings(tx, listed.rows, { now: new Date() }) };
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  const tripPath = (c: Context<PrincipalEnv>, id: string | null, suffix = "") =>
    id === null ? c.req.path : `/v1/trips/${id}${suffix}`;
  const prefix = (c: Context<PrincipalEnv>) => c.get("scopePrefix");

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const {
      limit,
      offset,
      total,
      cursor,
      status,
      driverId,
      truckId,
      loadId,
      fleetId,
      from,
      to,
      q,
      order,
      sort,
    } = c.req.valid("query");
    const owner = reachFilter<{ driverId: string } | { truckId: string } | "none" | undefined>(tripReach(p), {
      all: () => undefined,
      nothing: () => "none",
      driver: (id) => ({ driverId: id }),
      truck: (id) => ({ truckId: id }),
    });
    const stops = showsListedStops(p);
    const window = windowOf({ from, to });
    if ((window || (sort && !sort.endsWith("tripNumber"))) && !stops) {
      throw insufficientScope(SCOPE.stopsRead, prefix(c));
    }
    const { standings, ...listed } = await readWithPlans((tx) =>
      listTrips(tx, {
        limit,
        offset,
        total,
        statuses: status,
        window,
        search: q === undefined ? undefined : { text: q, stops },
        driverId,
        truckId,
        loadId,
        fleetId,
        owner,
        ...placeOf({ cursor, sort, order }),
      }),
    );
    const { items, ...more } = page(listed, limit, (row) => orderedCursor(row.id, order));
    const [suggested, origins] = await Promise.all([suggestions(p, items), originsOf(deps.db, items)]);
    return c.json(
      {
        items: items.map(
          (row) =>
            presentTrip(p, row, {
              suggested: suggested.get(row.id) ?? null,
              origin: origins.get(row.id),
              standings: standings.get(row.id),
            }) as TripBody,
        ),
        ...more,
      },
      200,
    );
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const { rows, standings } = await readWithPlans(async (tx) => {
      const found = id ? await findTrip(tx, id) : undefined;
      return { rows: found ? [found] : [] };
    });
    const [row] = rows;
    if (!row || !canReadTrip(p, row)) throw noSuchTrip();
    const expenses = await expensesOf(deps.db, p, { tripId: row.id });
    const suggested = (await suggestions(p, [row])).get(row.id) ?? null;
    const origin = (await originsOf(deps.db, [row])).get(row.id);
    return c.json(
      {
        ...(presentTrip(p, row, { suggested, origin, standings: standings.get(row.id) }) as TripBody),
        ...expenses,
      },
      200,
    );
  });

  app.openapi(stopsRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findTrip(deps.db, id) : undefined;
    if (!row || !inReach(reachOf(p, SCOPE.stopsRead), ownersOfTrip(row))) throw noSuchTrip();
    const shown = presentTrip(p, row, { stopsOnly: true }) as TripBody;
    return c.json({ items: shown.stops ?? [] }, 200);
  });

  app.openapi(mapRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findTrip(deps.db, id) : undefined;
    if (!row || !canReadTripRoute(p, ownersOfTrip(row))) throw noSuchTrip();
    // A first leg that starts where the truck was seen shows where it was.
    const seen = canReadTruckOnTrip(p, row) ? [row] : [];
    const legs = (await routesOf(deps.db, [row], { lines: true, seen })).get(row.id) ?? [];
    const stops = row.stops
      .filter((s) => s.skippedAt === null)
      .map((s) => ({ id: s.id, arrivedAt: s.actualArrival, departedAt: s.actualDeparture }));
    const over = row.completedAt !== null || row.cancelledAt !== null;
    const current = over ? null : currentLeg(legs, stops, row.dispatchedAt);
    const view = routeView({
      provider: await routesBy(deps),
      legs,
      stops,
      current,
      fix: current ? await fixShown(p, row) : null,
      asked: stillAsked(row),
    });
    return c.json(presentTripRoute(p, view), 200);
  });

  app.openapi(createTripRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.tripsWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/trips",
      async (tx, current) => {
        if (input.stops) assertStillHolds(current, SCOPE.stopsWrite, prefix(c));
        if (input.payRates) assertStillHolds(current, SCOPE.payWrite, prefix(c));
        const row = await createTrip(tx, current, input);
        return { status: 201, body: await afterWrite(tx, current, row) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return c.json(body as TripBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const body = await write(c, SCOPE.tripsWrite, "PATCH", tripPath(c, id), async (tx, current) => {
      if (patch.stops) assertStillHolds(current, SCOPE.stopsWrite, prefix(c));
      if (patch.payRates || patch.driverRates || patch.paidHours)
        assertStillHolds(current, SCOPE.payWrite, prefix(c));
      return id === null ? undefined : updateTrip(tx, current, id, patch);
    });
    return c.json(body, 200);
  });

  app.openapi(payRoute, async (c) => {
    const id = idOf(c.req.valid("param").id);
    const fix = c.req.valid("json");
    const body = await write(c, SCOPE.payWrite, "PATCH", tripPath(c, id, "/pay"), async (tx, current) =>
      id === null ? undefined : correctTripPay(tx, current, id, fix, (row) => canReadTrip(current, row)),
    );
    return c.json(body, 200);
  });

  app.openapi(updateStopRoute, async (c) => {
    const params = c.req.valid("param");
    const id = idOf(params.id);
    const stopId = idOf(params.stopId);
    const edit = c.req.valid("json");
    // Every key the caller sent, before parsing could drop any.
    const sent = Object.keys((await c.req.json()) as Record<string, unknown>);
    const path = id === null || stopId === null ? c.req.path : `/v1/trips/${id}/stops/${stopId}`;
    const body = await write(c, SCOPE.stopsWriteSelf, "PATCH", path, async (tx, current) => {
      const allowed = checkStopWrite(current.scopes, { op: "update", fields: sent });
      if ("deny" in allowed) throw stopWriteRefusal(allowed, prefix(c));
      if (id === null || stopId === null) return undefined;
      const reach = reachOf(current, SCOPE.stopsWrite);
      return updateTripStop(tx, current, id, stopId, edit, new Date(), (row) =>
        inReach(reach, ownersOfTrip(row)),
      );
    });
    return c.json(body, 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, SCOPE.tripsDelete);
    await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "DELETE",
      tripPath(c, id),
      async (tx, current) => {
        if (id === null || !(await deleteTrip(tx, current, id))) throw noSuchTrip();
        return { status: 204, body: {} };
      },
      authority.config,
      authority.current,
    );
    return c.body(null, 204);
  });

  const simple = (
    route: typeof dispatchRoute,
    method: string,
    suffix: string,
    run: (tx: Tx, current: SignedIn, id: string) => Promise<TripRecord | undefined>,
  ) =>
    app.openapi(route, async (c) => {
      const id = idOf(c.req.param("id") ?? "");
      const body = await write(c, SCOPE.tripsWrite, method, tripPath(c, id, suffix), (tx, current) =>
        id === null ? Promise.resolve(undefined) : run(tx, current, id),
      );
      return c.json(body, 200);
    });

  app.openapi(confirmRoute, async (c) => {
    const params = c.req.valid("param");
    const [id, driverId] = [idOf(params.id), idOf(params.driverId)];
    const { version } = c.req.valid("json");
    const path = id && driverId ? `/v1/trips/${id}/confirmations/${driverId}` : c.req.path;
    const body = await write(c, SCOPE.tripsWrite, "PUT", path, async (tx, current) => {
      // Its locks come first: the answer may fill in the trip's miles.
      if (!id || !driverId || !(await lockTrip(tx, id))) return undefined;
      const told = await confirmPlan(tx, current, { tripId: id, driverId, version, via: "office" });
      return told ? findTrip(tx, id) : undefined;
    });
    return c.json(body, 200);
  });

  simple(dispatchRoute, "PUT", "/dispatch", async (tx, current, id) => {
    const row: (TripRecord & { warnings?: string[] }) | undefined = await dispatchTrip(tx, current, id);
    if (!row) return undefined;
    const late =
      readsAllHours(current) && (await featureOn(tx, "hours_of_service")) ? await hoursWarnings(tx, row) : [];
    return late.length ? { ...row, warnings: [...(row.warnings ?? []), ...late] } : row;
  });
  simple(undispatchRoute, "DELETE", "/dispatch", (tx, current, id) => undispatchTrip(tx, current, id));
  simple(reinstateRoute, "DELETE", "/cancellation", (tx, current, id) => reinstateTrip(tx, current, id));
  // What a completed trip has is what is paid, so it is brought in step first.
  simple(completeRoute, "PUT", "/completion", async (tx, current, id) => {
    const [row] = await tx.select().from(trip).where(eq(trip.id, id));
    if (row?.status === "delivered") await fillNow(tx, row);
    return completeTrip(tx, current, id);
  });
  simple(reopenRoute, "DELETE", "/completion", (tx, current, id) => reopenTrip(tx, current, id));

  app.openapi(cancelRoute, async (c) => {
    const id = idOf(c.req.param("id") ?? "");
    // Validated already by the route; parsed again only for its type.
    const input = CancelBody.parse(await c.req.json());
    const body = await write(c, SCOPE.tripsWrite, "PUT", tripPath(c, id, "/cancellation"), (tx, current) =>
      id === null ? Promise.resolve(undefined) : cancelTrip(tx, current, id, input),
    );
    return c.json(body, 200);
  });
}
