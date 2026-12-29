import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { PrincipalEnv, SignedIn } from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { featuresOff } from "../features/store.js";
import { caller } from "../fleet/http.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { problemResponse } from "../http/fields.js";
import { decodeCursor, listParamsSchema, page, totalField } from "../http/pagination.js";
import { Problem } from "../http/problems.js";
import {
  type AttentionItem,
  mayHaveSection,
  mayPlanHours,
  presentAttention,
  tripsInReach,
} from "../policy/attention.js";
import { classifyRoute } from "../policy/credentials.js";
import { TO_CONFIRM } from "../trips/planChanges.js";
import {
  ATTENTION_KIND_NAMES,
  ATTENTION_SECTIONS,
  type AttentionSection,
  COMPLIANCE_ITEMS,
  FIXES,
  LATE_BASES,
  MILES,
  SUBJECT_TYPES,
  sectionOn,
  URGENCIES,
} from "./kinds.js";
import { needsAttention } from "./store.js";

// What needs the caller now, and how much of it there is, over HTTP. No
// sentences: a client words each item from its kind and facts.

const at = (description: string) => z.string().optional().openapi({ description });
const localTime = (what: string) =>
  z
    .string()
    .nullable()
    .optional()
    .openapi({ description: `${what}, local to the stop, with its offset` });
const count = z.number().int();

const Reference = z
  .object({
    type: z.enum(SUBJECT_TYPES),
    id: z.string().openapi({ description: "A uuid; for ifta_return the quarter, such as 2026-Q3" }),
    label: z.string().openapi({
      description:
        "What people call it: a trip, load, invoice or unit number, a name, a record's paper, a quarter. " +
        "A defect's is its unit's number, a device's the tablet's name, an expense's who was paid, else its category, a statement's the driver, a bill's number, a tip's facility",
    }),
  })
  .openapi("AttentionReference");

const FactsBody = z
  .object({
    stopId: at("trip_*: the trip stop it is about (trip_silent: the next one)"),
    loadStopId: z.string().nullable().optional().openapi({
      description: "The load's stop, for trip_* (null: a stop of the trip's own) and load_uncovered",
    }),
    stopName: z.string().optional(),
    stopType: z.string().optional().openapi({ description: "As a trip stop's type" }),
    appointmentStart: localTime("The appointment, or when its window opens"),
    appointmentEnd: localTime("When the window closes; null for a set time"),
    eta: localTime("trip_late: the ETA; null when none is recorded"),
    opensAt: localTime("trip_late: when the facility next opens, if it is closed at the ETA"),
    basis: z
      .enum(LATE_BASES)
      .optional()
      .openapi({
        description:
          "How it is known to be late. passed: the appointment has gone by with no arrival; eta: the ETA is past " +
          "it; plan: driving from now, by the hours entered, gets there late; best_case: even a fully rested driver, " +
          "driving straight there from where the truck was last known to be, can't make it",
      }),
    minutesLate: count.optional().openapi({
      description:
        "Past the appointment's end: so far, or as expected, whichever is more. With basis best_case, at the very least",
    }),
    rest: z
      .enum(["break", "split_rest", "rest", "recap", "restart"])
      .optional()
      .openapi({
        description:
          "trip_hours_short: the longest stop the hours force before that stop: a 30-minute break, part of a split rest, a 10-hour " +
          "rest, waiting for cycle hours to come back at midnight, a 34-hour restart",
      }),
    splitHelps: z.boolean().optional().openapi({
      description: "trip_hours_short: resting in a split sleeper berth would make every appointment",
    }),
    hoursEstimated: z
      .boolean()
      .optional()
      .openapi({
        description:
          "With basis plan: whether a driver's hours were carried on since they were entered by what the truck was " +
          "seen to do, instead of being only as entered",
      }),
    lastReportAt: z
      .string()
      .datetime()
      .optional()
      .openapi({
        description:
          "trip_silent: the last position, check call, hours entry or stop time. This and minutesSilent are shown " +
          "with positions:read, check-calls:read and hos:read",
      }),
    minutesSilent: count.optional(),
    tabletSeenAt: z
      .string()
      .datetime()
      .nullable()
      .optional()
      .openapi({
        description:
          "tablet_silent, and trip_silent where the truck has a tablet: when the tablet last called the server; null: " +
          "never since it was paired. This and the other tablet facts are shown with devices:read",
      }),
    tabletOnPower: z.boolean().nullable().optional().openapi({
      description: "Whether it had power when it last said; null: it never said",
    }),
    tabletBatteryPercent: count.nullable().optional(),
    tabletUnsent: count.nullable().optional().openapi({
      description: "Things saved on it that the server had not had yet",
    }),
    missing: z
      .array(z.enum(["truck", DRIVER_KIND]))
      .optional()
      .openapi({ description: "trip_unassigned" }),
    minutesHeld: count.optional().openapi({
      description: "trip_held: since the arrival, or the appointment when the truck came early",
    }),
    minutesOver: count.optional().openapi({ description: "trip_held: past the free time" }),
    toConfirm: z.enum(TO_CONFIRM).optional().openapi({
      description:
        "trip_unconfirmed: what the driver (in related) has not confirmed, as a trip's confirmations",
    }),
    minutesWaiting: count.optional(),
    missingMiles: z.array(z.enum(MILES)).optional().openapi({ description: "trip_miles_missing" }),
    missingDocuments: z
      .array(z.string())
      .optional()
      .openapi({ description: "load_papers_missing: document types the customer requires" }),
    deliveredAt: z.string().datetime().optional(),
    amount: z.number().optional().openapi({
      description:
        "The load's revenue, or the invoice's total. These and an invoice's sums are shown with rates:read only",
    }),
    balance: z.number().optional(),
    amountPaid: z.number().optional(),
    dueOn: z.string().nullable().optional().openapi({
      description:
        "YYYY-MM-DD: when an invoice, bill, service or return is due, a driver is to be paid, or a paper runs out. Null: due by miles or hours only",
    }),
    daysLeft: count.nullable().optional().openapi({ description: "To dueOn; negative once past" }),
    promisedOn: z.string().nullable().optional().openapi({
      description: "From the latest collection note; shown with revenue-settlements:read",
    }),
    followUpOn: z.string().nullable().optional(),
    serviceId: z.string().optional(),
    serviceName: z.string().optional(),
    milesLeft: z.number().nullable().optional().openapi({ description: "Negative once past" }),
    engineHoursLeft: z.number().nullable().optional(),
    maintenanceId: z.string().nullable().optional().openapi({
      description: "maintenance_overdue: the open maintenance record already booked for it",
    }),
    category: z
      .string()
      .optional()
      .openapi({ description: "As a maintenance record's, defect's or expense's category" }),
    description: z.string().optional().openapi({ description: "defect_open: what was reported" }),
    unsafe: z.boolean().optional(),
    item: z.enum(COMPLIANCE_ITEMS).optional().openapi({ description: "compliance_*: what runs out" }),
    recordKind: z
      .string()
      .optional()
      .openapi({ description: "For item record: permit, filing or insurance" }),
    recordType: z.string().optional(),
    recordName: z.string().nullable().optional().openapi({ description: "Given for type other" }),
    quarter: z.string().optional(),
    vendor: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: "expense_to_review: who was paid; bill_due: who is to be" }),
    cost: z.number().optional().openapi({
      description:
        "expense_to_review: what the receipt says was paid; settlement_to_pay: the net pay; bonus_to_review: what it comes to; bill_due: what is still owed",
    }),
    periodStart: at("settlement_* and bonus_to_review: the first day it is for, YYYY-MM-DD"),
    periodEnd: at("The last day it is for"),
    lines: count.optional().openapi({ description: "bank_lines_to_match: how many are not matched yet" }),
    topic: at("tip_to_review: what it is about, as a facility tip's topic"),
    review: z.enum(["to_review", "waiting", "changed"]).optional().openapi({
      description:
        "bonus_to_review: not decided yet, short of something, or decided and changed since: as GET /v1/bonus-awards/review",
    }),
    awardId: at("bonus_to_review, changed: the decision to keep or undo"),
    incurredOn: at("expense_to_review: the day it was spent, YYYY-MM-DD"),
  })
  .openapi("AttentionFacts");

const Item = z
  .object({
    key: z.string().openapi({
      description:
        "The same for the same problem in every answer, though its urgency changes or due soon becomes overdue. Opaque",
    }),
    kind: z.enum(ATTENTION_KIND_NAMES),
    section: z.enum(ATTENTION_SECTIONS),
    urgency: z.enum(URGENCIES),
    dueAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({
        description:
          "When it became, or becomes, a problem: the appointment, the end of the due day where the fleet is, the " +
          "delivery, the report, when an expense was entered, or last sent back after a rejection. Null when it is not by a time, or follows from one the caller may not see",
      }),
    subject: Reference,
    related: z.array(Reference).openapi({
      description:
        "What else it touches: a trip's truck, drivers and the load of that stop; a load's or invoice's customer " +
        "and loads (one never sent: its customer); a defect's unit; a record's holder; a tablet's truck, with its trip under way and drivers; an expense's driver, truck and trailer; a statement's or bonus's driver; a bill's nothing",
    }),
    facts: FactsBody,
    operations: z
      .array(z.enum(FIXES))
      .min(1)
      .openapi({
        description:
          "Operation ids that put it right, the likeliest first: only those this caller's scopes " +
          "allow on the subject. The record's own state can still refuse one",
      }),
  })
  .openapi("AttentionItem");

const Counts = z
  .object({
    section: z.enum(ATTENTION_SECTIONS),
    total: count,
    now: count,
    today: count,
    soon: count,
  })
  .openapi("AttentionCounts");

const SHOWS =
  "Worked out from the records at each call and never stored: an item goes when its cause does. An item is given " +
  "only to a caller who may read what it speaks of and could call one of the operations that put it right, so any " +
  "signed-in caller may ask, and one who could act on nothing gets nothing.";

const ListQuery = listParamsSchema.extend({
  section: z.enum(ATTENTION_SECTIONS).optional().openapi({ description: "All of them when left out" }),
  kind: z.enum(ATTENTION_KIND_NAMES).optional(),
  urgency: z.enum(URGENCIES).optional(),
});

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/attention",
    tags: ["attention"],
    operationId: "attention.list",
    summary: "List what needs the caller's attention",
    description: `Most urgent first, then by dueAt (null last). ${SHOWS}`,
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Items",
        content: json(
          z.object({
            asOf: z.string().datetime(),
            items: z.array(Item),
            nextCursor: z.string().nullable(),
            total: totalField,
          }),
        ),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  { kind: "authenticated" },
);

const countsRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/attention/counts",
    tags: ["attention"],
    operationId: "attention.counts",
    summary: "Count what needs the caller's attention, by section",
    description: `For menu badges. Counts exactly what the list gives. A section the caller could act on nothing in is left out. ${SHOWS}`,
    responses: {
      200: {
        description: "Counts",
        content: json(z.object({ asOf: z.string().datetime(), sections: z.array(Counts) })),
      },
    },
  }),
  { kind: "authenticated" },
);

const RANK = Object.fromEntries(URGENCIES.map((u, i) => [u, i])) as Record<
  (typeof URGENCIES)[number],
  number
>;

// Where an item stands: urgency, then when, then key, which no two share.
type Place = { u: number; d: string | null; k: string };
const placeOf = (i: AttentionItem): Place => ({ u: RANK[i.urgency], d: i.dueAt, k: i.key });
const compare = (a: Place, b: Place) => {
  if (a.u !== b.u) return a.u - b.u;
  if (a.d !== b.d) return a.d === null ? 1 : b.d === null || a.d < b.d ? -1 : 1;
  return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
};
const placeSchema = z.object({
  u: z.number().int(),
  d: z.string().nullable(),
  k: z.string(),
});
function afterPlace(cursor: string): Place {
  const parsed = placeSchema.safeParse(decodeCursor(cursor));
  if (!parsed.success)
    throw new Problem(400, "invalid-cursor", "Invalid Cursor", "The cursor could not be decoded");
  return parsed.data;
}

async function itemsFor(deps: AppDeps, p: SignedIn, only: AttentionSection | undefined, now: Date) {
  const off = await featuresOff(deps.db);
  const sections = ATTENTION_SECTIONS.filter(
    (s) => (!only || s === only) && mayHaveSection(p, s) && sectionOn(s, off),
  );
  const found = await needsAttention(deps.db, sections, {
    now,
    planHours: mayPlanHours(p),
    trips: tripsInReach(p),
    off,
  });
  // Loads and billing are read together: keep only the sections asked for.
  const mine = found.flatMap((c) => {
    const item = presentAttention(p, c);
    return item ? [{ item, unless: c.unless, alone: c.alone }] : [];
  });
  const keys = new Set(mine.map(({ item }) => item.key));
  const told = new Set(
    mine.flatMap(({ item, alone }) => (alone || item.kind === "trip_unconfirmed" ? [] : [item.subject.id])),
  );
  const items = mine
    .filter(
      ({ item, unless, alone }) => !(unless && keys.has(unless)) && !(alone && told.has(item.subject.id)),
    )
    .map(({ item }) => item)
    .filter((i) => sections.includes(i.section));
  return { sections, items };
}

export function mountAttentionRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(countsRoute, async (c) => {
    const p = caller(c);
    const now = new Date();
    const { sections, items } = await itemsFor(deps, p, undefined, now);
    const of = (section: AttentionSection, urgency?: string) =>
      items.filter((i) => i.section === section && (!urgency || i.urgency === urgency)).length;
    return c.json(
      {
        asOf: now.toISOString(),
        sections: sections.map((section) => ({
          section,
          total: of(section),
          now: of(section, "now"),
          today: of(section, "today"),
          soon: of(section, "soon"),
        })),
      },
      200,
    );
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, offset, total, section, kind, urgency } = c.req.valid("query");
    const after = cursor ? afterPlace(cursor) : null;
    const now = new Date();
    const { items } = await itemsFor(deps, p, section, now);
    const matching = items
      .filter((i) => (!kind || i.kind === kind) && (!urgency || i.urgency === urgency))
      .sort((a, b) => compare(placeOf(a), placeOf(b)));
    const rows = after ? matching.filter((i) => compare(placeOf(i), after) > 0) : matching.slice(offset ?? 0);
    const listed = { rows, total: total ? matching.length : undefined };
    const { items: shown, ...more } = page(listed, limit, placeOf);
    return c.json({ asOf: now.toISOString(), items: shown as z.infer<typeof Item>[], ...more }, 200);
  });
}
