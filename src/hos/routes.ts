import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { type PrincipalEnv, requireScope, type SignedIn, scopeMissing } from "../core/auth/principal.js";
import { hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { HOS_DUTY_STATUSES, STOP_TYPES } from "../db/schema/index.js";
import { authorityFor, caller, IDEMPOTENT, idField, idOf, keyResponses } from "../fleet/http.js";
import { multiLine, problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { driverUnavailable, insufficientScope, notFound, Problem } from "../http/problems.js";
import { formatInZone } from "../loads/time.js";
import { classifyRoute } from "../policy/credentials.js";
import {
  canPlanTrip,
  mayEnterHours,
  mayReadHours,
  presentEarlierTrip,
  presentHours,
  presentWarning,
  readsAllHours,
} from "../policy/hos.js";
import { tenantTunables } from "../tenancy/settings.js";
import { findTrip } from "../trips/store.js";
import { Hours, type HoursBody, hoursFields, instant, minutes, toInput } from "./fields.js";
import { asEntry, type Estimate } from "./parked.js";
import { PLAN_EVENTS } from "./plan.js";
import { CYCLES, type HoursLeft, hoursLeft, MINUTE } from "./rules.js";
import {
  activeDriverIds,
  checkHours,
  hoursColumns,
  hoursNow,
  listHours,
  MAX_START_AHEAD,
  ownDriverIds,
  recordHours,
  statementOf,
} from "./store.js";
import { PLAN_VERDICTS, PLAN_WARNINGS, type Planned, planTrip } from "./trip.js";

// Hours of service planning over HTTP: enter the hours a driver has left,
// see what each driver has now, and plan a trip (or stops not booked yet)
// against them. A planning aid, never the record of duty status (HS1).

export const PLAN_NOTICE =
  "A planning aid, not a record of duty status. US property-carrier rules only; adverse driving conditions " +
  "and short-haul exceptions are not worked out. A split rest counts only with its long part in a sleeper berth. The driver's log decides.";

const local = (description: string) => z.string().openapi({ description });

const GivenHours = z.object(hoursFields).strict().openapi("HosHoursGiven");
const HoursCreate = z
  .object({
    driverId: idField.optional().openapi({
      description:
        "Left out: the caller, as a driver, or the one driver seated in a device's truck. Else needed",
    }),
    ...hoursFields,
    notes: multiLine(1_000).nullable().optional(),
  })
  .strict()
  .openapi("HosHoursCreate");

const Left = z
  .object({
    driveMinutes: z.number().int(),
    windowMinutes: z.number().int(),
    cycleMinutes: z.number().int(),
    breakMinutes: z.number().int(),
    drivableMinutes: z
      .number()
      .int()
      .openapi({ description: "The least of the four: driving possible without stopping" }),
  })
  .openapi("HosHoursLeft");

const Entry = z
  .object({
    asOf: z.string().datetime(),
    status: z.enum(HOS_DUTY_STATUSES),
    driveMinutes: z.number().int(),
    windowMinutes: z.number().int(),
    cycleMinutes: z.number().int(),
    breakMinutes: z.number().int(),
    restingSince: z.string().datetime().nullable(),
    recapMinutes: z.array(z.number().int()),
  })
  // Both answers share one description in the document: the first one's would
  // stand for the other too.
  .openapi("HosHoursReady", {
    description:
      "Hours to enter as they are, with the driverId. ifOffDuty: when the driver was off duty all the time parked " +
      "(and through the rests in `rests` before it): at rest while still parked; back on duty once it is over, with " +
      "the rest in its clocks. ifOnDuty: when they were on duty then (and through every one of `rests`)",
  });

const EstimateView = z
  .object({
    seenAt: z.string().datetime().openapi({ description: "The last position used" }),
    rests: z.array(z.object({ from: z.string().datetime(), to: z.string().datetime() })).openapi({
      description:
        "Times since the hours were entered that the truck was parked 10 hours or more, counted as off duty " +
        "though nobody said so",
    }),
    parked: z
      .object({
        from: z.string().datetime(),
        to: z.string().datetime().nullable().openapi({ description: "Null: still parked" }),
        atStop: z.boolean().openapi({ description: "At a pickup or delivery of the driver's trip" }),
        counted: z.enum(["rest", "unconfirmed", "short"]).openapi({
          description:
            "rest: counted as a 10-hour rest. unconfirmed: long enough for one, but at a stop, or with the " +
            "truck not seen for part of it: ask the driver. short: under 10 hours, counted as on duty; " +
            "don't ask of these unprompted, since a driver who worked for part of it would confirm too long a rest",
        }),
        ifOffDuty: Entry,
        ifOnDuty: Entry,
      })
      .nullable()
      .openapi({
        description:
          "The time parked to ask about: the latest of 10 hours or more, else the latest of 30 minutes or more. " +
          "Null when there is none that would settle the hours: enter them. To confirm or correct it, send ifOffDuty or " +
          "ifOnDuty, with the driverId, to POST /v1/hos/hours",
      }),
  })
  .openapi("HosEstimate");

const REST_BROKEN =
  "True when the entry goes on with a rest from an earlier entry (the same start), its clocks are not what that " +
  "rest would have left, and the driver drove in between, by the truck's positions, a trip stop or an entry on duty. " +
  "The rest then counts from asOf only";
// Entered hours as answered to whoever entered them.
const HoursEntered = Hours.extend({
  restBroken: z.boolean().openapi({ description: REST_BROKEN }),
}).openapi("HosHoursEntered");

const Available = z
  .object({
    driver: z.object({ id: z.string(), name: z.string() }),
    entered: z
      .union([Hours, z.null()])
      .openapi({ description: "The hours that count: the latest asOf entered" }),
    now: Left.nullable().openapi({
      description:
        "What is left now, carried on from the hours entered by what the driver's truck was seen to do (estimate). " +
        "What was not seen counts as resting for a driver entered at rest, and as driving for one on duty. " +
        "Null when the hours can't be used",
    }),
    unusable: z
      .enum(["none", "too_old", "moved_since", "may_have_rested"])
      .nullable()
      .openapi({
        description:
          "Why now is null: none entered; entered on duty over 14 hours ago or at rest over 7 days ago; or a " +
          "trip stop was reached since a rest was entered; or the truck was parked or not seen for 10 hours or more, " +
          "and nobody said whether the driver was off duty",
      }),
    estimate: EstimateView.nullable().openapi({
      description:
        "What the truck's positions added since the hours were entered. Null when nothing: no positions since, a " +
        "driver still at rest as entered, two drivers aboard, or HOS_FROM_POSITIONS off",
    }),
    restBroken: z.boolean().openapi({ description: `Of the hours entered. ${REST_BROKEN}` }),
  })
  .openapi("HosAvailable");

const PlanStopResult = z
  .object({
    tripStopId: z.string().nullable(),
    name: z.string().nullable(),
    arriveAt: local("Local time in the stop's time zone, with its offset"),
    departAt: z.string(),
    appointmentStart: z.string().nullable(),
    appointmentEnd: z.string().nullable(),
    lateMinutes: z.number().int(),
    miles: z.number().openapi({ description: "Driven to it in this plan" }),
    hoursOnArrival: z.array(Left).openapi({ description: "One for each of `drivers`, in the same order" }),
  })
  .openapi("HosPlanStop");

const PlanEventView = z
  .object({
    type: z.enum(PLAN_EVENTS).openapi({
      description:
        "drive; pre_trip and service (on duty, not driving); wait (early for a stop, or it is closed; off duty); break (30 " +
        "minutes); rest (10 hours); split_rest (one part of a split rest, in the sleeper berth); recap (waiting for hours to come back at midnight); restart (34 hours)",
    }),
    from: local("In timezone, with its offset"),
    to: z.string(),
    driver: z.number().int().nullable().openapi({
      description: "Who drives or works, by place in `drivers`; null when all are off duty",
    }),
    stop: z.number().int().nullable().openapi({
      description: "The stop driven toward or worked at, by place in `stops`; null when none",
    }),
    miles: z.number(),
    milesToStop: z.number().openapi({ description: "Left to drive to that stop when it ends" }),
  })
  .openapi("HosPlanEvent");

const Plan = z
  .object({
    verdict: z.enum(PLAN_VERDICTS).openapi({
      description:
        "late: an appointment is missed. on_time: every one is made with the hours entered. unknown: nothing " +
        "says late, but hours, miles or appointments are missing",
    }),
    notice: z.string(),
    plannedAt: z.string().datetime(),
    timezone: z.string(),
    averageSpeedMph: z.number(),
    drivers: z.array(
      z.object({
        id: z.string().nullable(),
        name: z.string().nullable(),
        assumedRested: z.boolean().openapi({ description: "No usable hours: planned as fully rested" }),
        hoursAsOf: z.string().datetime().nullable(),
        hoursAtEnd: Left,
      }),
    ),
    after: z
      .array(
        z.object({ tripId: z.string().nullable(), tripNumber: z.string().nullable(), finishAt: z.string() }),
      )
      .openapi({
        description:
          "Trips finished first, each with its own drivers; this plan starts when they end. Id and number are null for a trip the caller can't read",
      }),
    startAt: z.string(),
    finishAt: z.string(),
    miles: z.number(),
    drivingMinutes: z.number().int(),
    cycleStrategy: z.enum(["recap", "restart"]).nullable().openapi({
      description:
        "The 60 or 70 hours ran out: hours back at midnight, or a 34-hour restart, whichever is less late",
    }),
    leaveBy: z
      .string()
      .nullable()
      .openapi({
        description:
          "A late start, to a quarter of an hour, that still makes every appointment, resting until then; a later " +
          "one may exist, but this one works. Null when late, under way, after another trip, with nothing due, or " +
          "with the miles to the first stop unknown",
      }),
    splitSleeper: z.boolean().openapi({
      description:
        "Whether rests were taken in a sleeper berth and could be split (49 CFR 395.1(g)): asked for, or a " +
        "driver's hours say they are doing it. True does not mean a rest was split",
    }),
    splitSuggestion: z
      .object({
        verdict: z.enum(PLAN_VERDICTS),
        finishAt: z.string(),
        rests: z
          .array(z.object({ from: z.string(), to: z.string(), sleeper: z.boolean() }))
          .openapi({ description: "The rests shorter than 10 hours it takes; sleeper: in the berth" }),
        owes: z
          .array(z.object({ driver: z.number().int(), minutes: z.number().int(), sleeper: z.boolean() }))
          .openapi({
            description:
              "The rest that must still follow for its driving to be within the limits, by place in `drivers`; " +
              "sleeper: in the berth",
          }),
      })
      .nullable()
      .openapi({
        description:
          "For a plan that is late with full rests: a split sleeper berth makes every appointment. Ask again " +
          "with splitSleeper true for the whole plan. Null otherwise, with HOS_SPLIT_SLEEPER off, without usable " +
          "hours, or in a truck recorded without a berth",
      }),
    stops: z.array(PlanStopResult),
    events: z.array(PlanEventView),
    warnings: z.array(z.object({ code: z.enum(PLAN_WARNINGS), message: z.string() })),
  })
  .openapi("HosPlan");

const SPLIT_ASKED =
  "true: rests are taken in the sleeper berth and split where that is less late or done sooner. false: full " +
  "rests only and no suggestion, and the first part of a split entered gives nothing more back. Left out: split only for a driver whose hours say they are doing it";

const speed = z.number().min(20).max(75);
const PlanBody = z
  .object({
    driverId: idField.optional().openapi({
      description: "Planned with this driver's hours, after the trip they are on. Not with hours",
    }),
    hours: GivenHours.optional().openapi({
      description: "Hours to plan with, not kept. With neither this nor driverId: a rested driver",
    }),
    startAt: instant.optional().openapi({
      description: "Now when left out; at most 14 days ahead. The driver rests until then",
    }),
    averageSpeedMph: speed.optional(),
    splitSleeper: z.boolean().optional().openapi({ description: SPLIT_ASKED }),
    stops: z
      .array(
        z
          .object({
            name: z.string().max(200).optional(),
            facilityId: idField.optional().openapi({
              description:
                "Where it is: planned with that facility's hours, usual time and name. Needs facilities:read",
            }),
            type: z.enum(STOP_TYPES).optional().openapi({
              description:
                "Which of the facility's hours count: a pickup's or a delivery's; all when left out",
            }),
            miles: z.number().min(0).max(10_000).openapi({ description: "From the stop before" }),
            serviceMinutes: minutes(1440).optional().openapi({
              description:
                "On duty there; the facility's usual time, else HOS_SERVICE_MINUTES, when left out",
            }),
            appointmentStart: instant.optional(),
            appointmentEnd: instant.optional(),
          })
          .strict()
          .refine(
            (s) =>
              !s.appointmentEnd ||
              (s.appointmentStart && Date.parse(s.appointmentEnd) >= Date.parse(s.appointmentStart)),
            { message: "needs an appointmentStart, not after it", path: ["appointmentEnd"] },
          ),
      )
      .min(1)
      .max(50),
  })
  .strict()
  .refine((b) => !(b.driverId && b.hours), { message: "give driverId or hours, not both", path: ["hours"] })
  .openapi("HosPlanCreate");

const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const listOf = <T extends z.ZodTypeAny>(item: T) =>
  json(z.object({ items: z.array(item), nextCursor: z.string().nullable() }));
const reads = [SCOPE.hosRead, SCOPE.hosReadSelf] as const;

const enterRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/hos/hours",
    tags: ["hours of service"],
    operationId: "hos.hours.create",
    summary: "Enter the hours a driver has left",
    description:
      "As read off the driver's ELD or paper log, for planning. hos:write:self enters the caller's own, or for " +
      `a truck device those of a driver seated in it. Entries are never changed or deleted: enter them again. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.hosWrite, SCOPE.hosWriteSelf)],
    request: { body: { content: json(HoursCreate), required: true } },
    responses: {
      201: { description: "The hours entered", content: json(HoursEntered) },
      400: problemResponse("An invalid field or time, or no driver to enter them for (validation)"),
      409: problemResponse(
        "An unknown or archived driver, or not one the caller enters hours for (driver-unavailable), or " +
          "idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(SCOPE.hosWrite, SCOPE.hosWriteSelf),
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/hos/hours",
    tags: ["hours of service"],
    operationId: "hos.hours.list",
    summary: "List the hours entered, newest first",
    middleware: [requireScope(...reads)],
    request: { query: listParamsSchema.extend({ driverId: idField.optional() }) },
    responses: {
      200: { description: "Hours entered", content: listOf(Hours) },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(...reads),
);

const availableRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/hos/available",
    tags: ["hours of service"],
    operationId: "hos.available",
    summary: "What each active driver has left now",
    description: "Worked out from the last hours entered. With hos:read:self, only the caller's own.",
    middleware: [requireScope(...reads)],
    request: { query: listParamsSchema },
    responses: {
      200: { description: "Drivers, by id", content: listOf(Available) },
      400: problemResponse("A bad cursor (invalid-cursor)"),
    },
  }),
  scoped(...reads),
);

const planRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/hos/plan",
    tags: ["hours of service"],
    operationId: "hos.plan",
    summary: "Plan stops that are not a trip yet",
    description: "Whether a driver could take a load, before booking it. Nothing is kept.",
    middleware: [requireScope(...reads)],
    request: { body: { content: json(PlanBody), required: true } },
    responses: {
      200: { description: "The plan", content: json(Plan) },
      400: problemResponse("An invalid field or time (validation)"),
      409: problemResponse(
        "No such driver, or not the caller's (driver-unavailable); no such facility (facility-unavailable); " +
          "stops that can't be planned (hours-plan)",
      ),
      403: problemResponse("A facilityId without facilities:read (insufficient_scope)"),
    },
  }),
  scoped(...reads),
);

const tripPlanRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/trips/{id}/hours-plan",
    tags: ["hours of service"],
    operationId: "trips.hoursPlan",
    summary: "Plan a trip against its drivers' hours",
    description:
      "The breaks and rests the rest of the trip needs, when each stop is reached and the hours left on " +
      "arrival. Worked out each time, from the trip's miles, the truck's last position and the last hours " +
      "entered. Needs the trip and its stops too (trips:read and stops:read, or their :self forms on an own trip).",
    middleware: [requireScope(...reads)],
    request: {
      params: z.object({ id: z.string() }),
      query: z.object({
        startAt: instant.optional().openapi({
          description: "When the trip starts, at most 14 days ahead; now when left out. Not once under way",
        }),
        averageSpeedMph: z.coerce.number().min(20).max(75).optional(),
        splitSleeper: z.enum(["true", "false"]).optional().openapi({ description: SPLIT_ASKED }),
      }),
    },
    responses: {
      200: { description: "The plan", content: json(Plan) },
      400: problemResponse("An invalid field or time (validation)"),
      403: problemResponse("Without a scope for trips or stops (insufficient_scope)"),
      404: problemResponse("No such trip, or not the caller's (not-found)"),
      409: problemResponse(
        "A trip that is over (trip-state), or one that can't be planned: no miles, no stop left, or startAt " +
          "given for a trip under way (hours-plan)",
      ),
    },
  }),
  scoped(...reads),
);

// Down to a whole minute, less the half second that rounding driving times leaves.
const inMinutes = (ms: number) => Math.floor((ms + 500) / MINUTE);
const leftView = (h: HoursLeft) => ({
  driveMinutes: inMinutes(h.drive),
  windowMinutes: inMinutes(h.window),
  cycleMinutes: inMinutes(h.cycle),
  breakMinutes: inMinutes(h.breakIn),
  drivableMinutes: inMinutes(h.drivable),
});
const tenth = (n: number) => Math.round(n * 10) / 10;

const isoOf = (ms: number) => new Date(ms).toISOString();
const estimateView = (e: Estimate, cycleLimit: number): z.infer<typeof EstimateView> => ({
  seenAt: isoOf(e.seenAt),
  rests: e.rests.map((r) => ({ from: isoOf(r.from), to: isoOf(r.to) })),
  parked: e.stay && {
    from: isoOf(e.stay.from),
    to: e.stay.to === null ? null : isoOf(e.stay.to),
    atStop: e.stay.atStop,
    counted: e.stay.counted,
    ifOffDuty: asEntry(e.stay.offDuty, cycleLimit),
    ifOnDuty: asEntry(e.stay.onDuty, cycleLimit),
  },
});

type StopLabel = {
  id: string | null;
  name: string | null;
  zone: string;
  start: Date | null;
  end: Date | null;
};

function planView(caller: SignedIn, p: Planned, labels: StopLabel[]): z.infer<typeof Plan> {
  const at = (ms: number, zone = p.zone) => formatInZone(new Date(ms), zone);
  const { events, stops } = p.result;
  return {
    verdict: p.verdict,
    notice: PLAN_NOTICE,
    plannedAt: new Date(p.now).toISOString(),
    timezone: p.zone,
    averageSpeedMph: p.mph,
    drivers: p.crew.map((m, i) => ({
      id: m.driver?.id ?? null,
      name: m.driver?.name ?? null,
      assumedRested: m.assumed,
      hoursAsOf: m.assumed ? null : (m.hours?.statement?.asOf.toISOString() ?? null),
      hoursAtEnd: leftView(p.result.left[i] as HoursLeft),
    })),
    after: p.after.map((a) => ({ ...presentEarlierTrip(caller, a.trip), finishAt: at(a.finishAt) })),
    startAt: at(p.result.startAt),
    finishAt: at(p.result.finishAt),
    miles: tenth(events.reduce((sum, e) => sum + e.miles, 0)),
    drivingMinutes: Math.round(
      events.reduce((sum, e) => sum + (e.type === "drive" ? e.to - e.from : 0), 0) / MINUTE,
    ),
    cycleStrategy: p.result.cycle,
    leaveBy: p.leave ? at(p.leave.startAt) : null,
    splitSleeper: p.split,
    splitSuggestion: p.suggestion && {
      verdict: p.suggestion.verdict,
      finishAt: at(p.suggestion.finishAt),
      rests: p.suggestion.rests.map((r) => ({ from: at(r.from), to: at(r.to), sleeper: r.berth })),
      owes: p.suggestion.owes.map((o) => ({
        driver: o.driver,
        minutes: Math.ceil(o.length / MINUTE),
        sleeper: o.berth,
      })),
    },
    stops: stops.map((s, i) => {
      const label = labels[i] as StopLabel;
      return {
        tripStopId: label.id,
        name: label.name,
        arriveAt: at(s.arrive, label.zone),
        departAt: at(s.depart, label.zone),
        appointmentStart: label.start ? at(label.start.getTime(), label.zone) : null,
        appointmentEnd: label.end ? at(label.end.getTime(), label.zone) : null,
        lateMinutes: Math.ceil(s.lateBy / MINUTE),
        miles: tenth(events.filter((e) => e.stop === i).reduce((sum, e) => sum + e.miles, 0)),
        hoursOnArrival: s.left.map(leftView),
      };
    }),
    events: events.map((e) => ({
      type: e.type,
      from: at(e.from),
      to: at(e.to),
      driver: e.driver,
      stop: e.stop,
      miles: tenth(e.miles),
      milesToStop: tenth(e.milesToStop),
    })),
    warnings: p.warnings.map((w) => presentWarning(caller, w)),
  };
}

const bad = (detail: string) => new Problem(400, "validation", "Bad Request", detail);

function startOf(given: string | undefined, now: Date): Date | undefined {
  if (!given) return undefined;
  const at = new Date(given);
  if (at.getTime() < now.getTime() - 15 * MINUTE) throw bad("startAt: must not be in the past");
  if (at.getTime() > now.getTime() + MAX_START_AHEAD) throw bad("startAt: at most 14 days ahead");
  return at;
}

export function mountHosRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(enterRoute, async (c) => {
    const p = caller(c);
    const { driverId: named, ...hours } = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.hosWriteSelf);
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/hos/hours",
      async (tx, current) => {
        const own = await ownDriverIds(tx, current);
        const driverId = named ?? (own.length === 1 ? own[0] : undefined);
        if (!driverId) throw bad("driverId: say whose hours these are");
        if (!mayEnterHours(current, driverId, own)) throw driverUnavailable("No driver has this id");
        const row = await recordHours(tx, current, driverId, { ...toInput(hours), notes: hours.notes });
        const [read] = await hoursNow(tx, [driverId], Date.now());
        // Not for hours that don't count, an entry with a later asOf standing.
        const restBroken = read?.statement?.id === row.id && read.restBroken;
        return { status: 201, body: { ...presentHours(current, row, own, true), restBroken } };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as z.infer<typeof HoursEntered>, 201);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, driverId } = c.req.valid("query");
    const own = await ownDriverIds(deps.db, p);
    const rows = await listHours(deps.db, {
      limit,
      driverId,
      only: readsAllHours(p) ? "all" : own,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentHours(p, row, own) as HoursBody), nextCursor }, 200);
  });

  app.openapi(availableRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor } = c.req.valid("query");
    const own = await ownDriverIds(deps.db, p);
    const ids = await activeDriverIds(deps.db, {
      limit,
      only: readsAllHours(p) ? "all" : own,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(ids, limit, (id) => ({ id }));
    const now = Date.now();
    const found = await hoursNow(deps.db, items, now);
    const { limit: cycleLimit } = CYCLES[(await tenantTunables(deps.db)).hosCycle];
    return c.json(
      {
        items: found.map((h) => ({
          driver: h.driver,
          entered: h.statement ? (presentHours(p, h.statement, own) as HoursBody) : null,
          now: h.projection.usable ? leftView(hoursLeft(h.projection.clocks, now)) : null,
          unusable: h.projection.usable ? null : h.projection.reason,
          estimate: h.estimate && estimateView(h.estimate, cycleLimit),
          restBroken: h.restBroken,
        })),
        nextCursor,
      },
      200,
    );
  });

  app.openapi(planRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const now = new Date();
    const tunables = await tenantTunables(deps.db);
    if (input.stops.some((s) => s.facilityId) && !hasScope(p.scopes, SCOPE.facilitiesRead)) {
      throw insufficientScope(SCOPE.facilitiesRead, c.get("scopePrefix"));
    }
    if (input.driverId) {
      const own = await ownDriverIds(deps.db, p, now);
      const [known] = mayReadHours(p, input.driverId, own)
        ? await hoursNow(deps.db, [input.driverId], now.getTime())
        : [];
      if (!known) throw driverUnavailable("No driver has this id");
    }
    let given = null;
    if (input.hours) {
      const h = toInput(input.hours);
      const asOf = checkHours(h, CYCLES[tunables.hosCycle].limit, now);
      given = statementOf(hoursColumns(h, asOf));
    }
    const when = (v: string | undefined) => (v ? new Date(v) : null);
    const planned = await planTrip(
      deps.db,
      {
        driverId: input.driverId ?? null,
        given,
        stops: input.stops.map((s) => ({
          name: s.name ?? null,
          miles: s.miles,
          service: s.serviceMinutes === undefined ? null : s.serviceMinutes * MINUTE,
          start: when(s.appointmentStart)?.getTime() ?? null,
          end: when(s.appointmentEnd)?.getTime() ?? null,
          facilityId: s.facilityId ?? null,
          type: s.type ?? null,
        })),
      },
      { now, startAt: startOf(input.startAt, now), mph: input.averageSpeedMph, split: input.splitSleeper },
    );
    const labels = input.stops.map((s, i) => ({
      id: null,
      name: planned.places[i]?.name ?? null,
      zone: planned.places[i]?.zone ?? planned.zone,
      start: when(s.appointmentStart),
      end: when(s.appointmentEnd),
    }));
    return c.json(planView(p, planned, labels), 200);
  });

  app.openapi(tripPlanRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const query = c.req.valid("query");
    for (const [plain, self] of [
      [SCOPE.tripsRead, SCOPE.tripsReadSelf],
      [SCOPE.stopsRead, SCOPE.stopsReadSelf],
    ] as const) {
      if (!hasScope(p.scopes, plain) && !hasScope(p.scopes, self)) {
        throw scopeMissing(p, plain, c.get("scopePrefix"), [self]);
      }
    }
    const now = new Date();
    const row = id ? await findTrip(deps.db, id) : undefined;
    if (!row || !canPlanTrip(p, row)) throw notFound("Trip not found");
    const planned = await planTrip(
      deps.db,
      { trip: row },
      {
        now,
        startAt: startOf(query.startAt, now),
        mph: query.averageSpeedMph,
        split: query.splitSleeper === undefined ? undefined : query.splitSleeper === "true",
      },
    );
    const labels = planned.refs.map((s) => ({
      id: s.id,
      name: s.label ?? s.loadStop?.label ?? s.place.name,
      zone: s.zone,
      start: s.plannedStart,
      end: s.plannedEnd,
    }));
    return c.json(planView(p, planned, labels), 200);
  });
}
