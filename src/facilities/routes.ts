import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { type FacilityContact, STOP_TYPES, TIMEZONE_SOURCES, WEEKDAYS } from "../db/schema/index.js";
import { archivedFilter, multiLine, problemResponse, singleLine, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { listParamsSchema, page } from "../http/pagination.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { notFound } from "../http/problems.js";
import { placeOf, sortedPageSchema, sortParam } from "../http/sorting.js";
import { UUID_RE } from "../ids.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadFacility, presentFacility } from "../policy/facilities.js";
import { openRing, POLYGON_MAX_POINTS, POLYGON_MIN_POINTS, polygonProblem } from "./polygon.js";
import {
  createFacility,
  deleteFacility,
  findFacility,
  listFacilities,
  regeocodeFacility,
  updateFacility,
} from "./store.js";

// Facilities over HTTP: list, read, create, update, delete, and geocode again.
// A facility created or moved without coordinates is geocoded in the
// background (src/facilities/geocode.ts); coordinates given are kept as set by
// hand. A facility no longer used is archived; delete is for one created by
// mistake.

const DRIVER_INSTRUCTIONS =
  "For whoever drives there: which gate, which dock, where to check in. Shown on every trip's stop here, to its " +
  "driver and truck device too";

const Contact = z
  .object({
    name: singleLine(200).optional(),
    role: singleLine(100).optional(),
    phone: singleLine(50).optional(),
    email: singleLine(320).optional(),
    notes: multiLine(2000)
      .optional()
      .transform((s) => s ?? undefined),
    forDrivers: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true: the name, role and phone (never the email or notes) show on the stops of a trip here, to its " +
          "driver and truck device too. Needs a phone",
      }),
  })
  .strict()
  .refine(
    ({ forDrivers: _, ...c }) => Object.values(c).some((v) => v !== undefined),
    "a contact needs at least one field",
  )
  .refine((c) => !c.forDrivers || c.phone !== undefined, {
    message: "a contact for drivers needs a phone",
    path: ["phone"],
  })
  .openapi("FacilityContact");

const optionalLine = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !/\p{Cc}/u.test(v), "must not contain control characters")
    .transform((v) => (v.trim() === "" ? null : v.trim()))
    .nullable()
    .optional()
    .transform((v) => v ?? null);

const AddressInput = z
  .object({
    line1: singleLine(200),
    line2: optionalLine(200),
    city: singleLine(100),
    state: singleLine(64)
      .transform((v) => v.toUpperCase())
      .openapi({ description: "A state or province code, such as TN; stored uppercase" }),
    postalCode: optionalLine(20),
    country: z
      .string()
      .regex(/^[A-Za-z]{2}$/, "must be an ISO 3166-1 alpha-2 code")
      .transform((v) => v.toUpperCase())
      .default("US")
      .openapi({ description: "ISO 3166-1 alpha-2; US when left out" }),
  })
  .strict()
  .openapi("FacilityAddressInput");

const Address = z
  .object({
    line1: z.string(),
    line2: z.string().nullable(),
    city: z.string(),
    state: z.string(),
    postalCode: z.string().nullable(),
    country: z.string(),
  })
  .openapi("FacilityAddress");

const OPENS = /^([01]\d|2[0-3]):[0-5]\d$/;
const CLOSES = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const windowFields = {
  opens: z.string().regex(OPENS, "must be a time from 00:00 to 23:59").openapi({ example: "07:00" }),
  closes: z.string().regex(CLOSES, "must be a time from 00:00 to 24:00").openapi({
    description:
      "Trucks are taken until then. Before opens: the next day. 24:00 is midnight at the end of the day",
    example: "15:30",
  }),
  for: z.enum(STOP_TYPES).optional().openapi({
    description: "Only pickups (shipping hours) or only deliveries (receiving hours); both when left out",
  }),
};
const spans = (w: { opens: string; closes: string }) => w.opens !== w.closes;
const SPANS = { message: "must not equal opens; all day is 00:00 to 24:00", path: ["closes"] };
const withFor = <T extends { for?: "pickup" | "delivery" | undefined }>({ for: only, ...rest }: T) => ({
  ...rest,
  ...(only ? { for: only } : {}),
});
const isDate = (d: string) => {
  const at = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().slice(0, 10) === d;
};
const Hours = z
  .object({
    weekly: z
      .array(
        z
          .object({
            days: z
              .array(z.enum(WEEKDAYS))
              .min(1)
              .max(7)
              .transform((given) => WEEKDAYS.filter((d) => given.includes(d))),
            ...windowFields,
          })
          .strict()
          .refine(spans, SPANS)
          .transform(withFor),
      )
      .min(1)
      .max(50)
      .openapi({
        description:
          "Windows it is open, each on the days listed. A day in none is closed. If every window is for " +
          "pickups, the hours for deliveries are not known, and the other way round",
      }),
    exceptions: z
      .array(
        z
          .object({
            date: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/)
              .refine(isDate, "must be a date, YYYY-MM-DD"),
            windows: z
              .array(z.object(windowFields).strict().refine(spans, SPANS).transform(withFor))
              .max(10)
              .openapi({ description: "In place of the weekly windows that open that day; empty: closed" }),
            note: singleLine(200).optional(),
          })
          .strict()
          .transform(({ note, ...e }) => ({ ...e, ...(note ? { note } : {}) })),
      )
      .max(100)
      .refine((list) => new Set(list.map((e) => e.date)).size === list.length, "a date is listed twice")
      .transform((list) => [...list].sort((a, b) => a.date.localeCompare(b.date)))
      .default([])
      .openapi({ description: "Holidays and other days that differ" }),
  })
  .strict()
  .openapi("FacilityHoursInput", {
    description: "In the facility's time zone",
  });

const ShownWindow = z.object({
  opens: z.string(),
  closes: z.string(),
  for: z.enum(STOP_TYPES).optional(),
});
export const ShownHours = z
  .object({
    weekly: z.array(ShownWindow.extend({ days: z.array(z.enum(WEEKDAYS)) })),
    exceptions: z.array(
      z.object({ date: z.string(), windows: z.array(ShownWindow), note: z.string().optional() }),
    ),
  })
  .openapi("FacilityHours");

const Facility = z
  .object({
    id: z.string(),
    name: z.string(),
    address: Address,
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    geocode: z
      .object({
        status: z.enum(["pending", "geocoded", "manual", "not_found", "failed"]).openapi({
          description:
            "pending: a geocode is queued; geocoded: the geocoder set lat and lng; manual: they were set by " +
            "hand; not_found: no geocoder matched the address; failed: the geocoders could not be reached " +
            "and it gave up. lat and lng are set exactly when it is geocoded or manual.",
        }),
        source: z.enum(["census", "nominatim"]).nullable().openapi({ description: "Geocoded only" }),
        matchedAddress: z
          .string()
          .nullable()
          .openapi({ description: "Geocoded only: the address as the geocoder matched it" }),
        geocodedAt: z.string().datetime().nullable(),
      })
      .openapi("FacilityGeocode"),
    timezone: z.string().nullable().openapi({ description: "An IANA time zone name" }),
    timezoneSource: z
      .enum(TIMEZONE_SOURCES)
      .nullable()
      .openapi({
        description:
          "manual: set by hand, and kept. coordinates: looked up from lat and lng, and again whenever they " +
          "change. state: provisional, the one zone of the address's state, until coordinates give one (only " +
          "US states, DC and territories that lie in a single zone). Null exactly when timezone is.",
      }),
    geofenceRadiusMeters: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "The geofence around the coordinates for automatic stop arrival and departure, in metres. Null: the " +
          "instance default (GEOFENCE_RADIUS_METERS). Not used while there is a geofencePolygon.",
      }),
    geofencePolygon: z
      .array(z.object({ lat: z.number(), lng: z.number() }))
      .nullable()
      .openapi({ description: "The geofence as a polygon, used in place of the circle; null: the circle" }),
    hours: ShownHours.nullable().openapi({
      description: "When it is open, in its time zone; null: not known",
    }),
    appointmentRequired: z
      .boolean()
      .nullable()
      .openapi({
        description:
          "true: trucks are taken by appointment only. false: without one too, in the order they come. Null: " +
          "not known",
      }),
    notes: z.string().nullable().openapi({ description: "For the office" }),
    driverInstructions: z.string().nullable().openapi({ description: DRIVER_INSTRUCTIONS }),
    tags: z.array(z.string()),
    contacts: z.array(
      z.object({
        name: z.string().optional(),
        role: z.string().optional(),
        phone: z.string().optional(),
        email: z.string().optional(),
        notes: z.string().optional(),
        forDrivers: z.boolean().optional(),
      }),
    ),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Facility");

const lat = z.number().min(-90).max(90);
const geofenceRadius = z.number().int().min(50).max(5000).nullable().openapi({
  description: "In metres, 50 to 5000; null uses the instance default",
});
const lng = z.number().min(-180).max(180);
const geofencePolygon = z
  .array(z.object({ lat, lng }).strict())
  // One more than kept, for a ring that repeats its first point.
  .max(POLYGON_MAX_POINTS + 1)
  .transform(openRing)
  .superRefine((points, ctx) => {
    const message = polygonProblem(points);
    if (message) ctx.addIssue({ code: "custom", message });
  })
  .nullable()
  .openapi({
    description:
      `The site's outline, ${POLYGON_MIN_POINTS} to ${POLYGON_MAX_POINTS} points in order, sides not crossing, ` +
      "used in place of the circle. It works without coordinates. null goes back to the circle",
  });
const appointmentRequired = z.boolean().nullable().openapi({
  description: "true: by appointment only; false: without one too; null: not known",
});
const tags = z
  .array(singleLine(64))
  .max(50)
  .transform((list) => [...new Set(list.map((t) => t.toLowerCase()))])
  .openapi({ description: "Stored lowercase, each once, in the order given" });
const contacts = z.array(Contact).max(50);
const notes = multiLine(10_000).nullable().openapi({ description: "For the office" });
const driverInstructions = multiLine(2_000).nullable().openapi({ description: DRIVER_INSTRUCTIONS });

const COORDINATES = "lat and lng are given together or not at all";
const paired = (b: { lat?: number | null | undefined; lng?: number | null | undefined }) =>
  (b.lat === undefined) === (b.lng === undefined) && (b.lat === null) === (b.lng === null);

const CreateBody = z
  .object({
    name: singleLine(200),
    address: AddressInput,
    lat: lat.optional(),
    lng: lng.optional(),
    timezone: timeZone
      .nullable()
      .optional()
      .openapi({
        description:
          "Set by hand. Left out or null: looked up from the coordinates once there are any, and until then " +
          "the state's zone when the state has only one",
      }),
    geofenceRadiusMeters: geofenceRadius.optional(),
    geofencePolygon: geofencePolygon.optional(),
    hours: Hours.nullable().optional(),
    appointmentRequired: appointmentRequired.optional(),
    notes: notes.optional(),
    driverInstructions: driverInstructions.optional(),
    tags: tags.optional(),
    contacts: contacts.optional(),
  })
  .strict()
  .refine(paired, { message: COORDINATES, path: ["lat"] })
  .openapi("FacilityCreate");

const PatchBody = z
  .object({
    name: singleLine(200).optional(),
    address: AddressInput.optional().openapi({
      description:
        "Replaces the whole address. A changed address without lat and lng clears the coordinates and " +
        "queues a geocode. One that differs in more than line 2 also clears a geofencePolygon not given " +
        "again.",
    }),
    lat: lat.nullable().optional().openapi({
      description: "With lng, set by hand. null for both clears them and queues a geocode",
    }),
    lng: lng.nullable().optional(),
    timezone: timeZone.nullable().optional().openapi({
      description:
        "Set by hand. null goes back to the zone at the coordinates (or the state's, until there are any)",
    }),
    geofenceRadiusMeters: geofenceRadius.optional(),
    geofencePolygon: geofencePolygon.optional(),
    hours: Hours.nullable().optional().openapi({ description: "Replaces the hours whole; null clears them" }),
    appointmentRequired: appointmentRequired.optional(),
    notes: notes.optional(),
    driverInstructions: driverInstructions.optional(),
    tags: tags.optional().openapi({ description: "Replaces the list" }),
    contacts: contacts.optional().openapi({ description: "Replaces the list" }),
    archived: z.boolean().optional().openapi({ description: "true archives it, false restores it" }),
  })
  .strict()
  .refine(paired, { message: `${COORDINATES}; null for both clears them`, path: ["lat"] })
  .openapi("FacilityPatch");

const ListQuery = listParamsSchema.extend({
  sort: sortParam(["name", "city"]),
  archived: archivedFilter,
  q: singleLine(200)
    .optional()
    .openapi({ description: "Text found anywhere in the name, address line 1 or city, ignoring case" }),
  state: singleLine(64)
    .transform((v) => v.toUpperCase())
    .optional()
    .openapi({ description: "Only facilities in this state or province" }),
  tag: singleLine(64)
    .transform((t) => t.toLowerCase())
    .optional()
    .openapi({ description: "Only facilities with this tag" }),
});
const FacilityId = z.object({ id: z.string() });

const read = { kind: "scoped", scopes: [SCOPE.facilitiesRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.facilitiesWrite] } as const;
const remove = { kind: "scoped", scopes: [SCOPE.facilitiesDelete] } as const;
const missing = problemResponse("No such facility (not-found)");
const IDEMPOTENT = "Accepts Idempotency-Key.";
const keyResponses = {
  413: payloadTooLargeResponse("1 MiB"),
  422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
};

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/facilities",
    tags: ["facilities"],
    operationId: "facilities.list",
    summary: "List facilities, oldest first",
    middleware: [requireScope(SCOPE.facilitiesRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Facilities",
        content: {
          "application/json": {
            schema: sortedPageSchema(Facility),
          },
        },
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  read,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/facilities/{id}",
    tags: ["facilities"],
    operationId: "facilities.get",
    summary: "Read one facility",
    middleware: [requireScope(SCOPE.facilitiesRead)],
    request: { params: FacilityId },
    responses: {
      200: { description: "The facility", content: { "application/json": { schema: Facility } } },
      404: missing,
    },
  }),
  read,
);

const createFacilityRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/facilities",
    tags: ["facilities"],
    operationId: "facilities.create",
    summary: "Create a facility",
    description:
      "Coordinates given are kept as set by hand. Without them the facility answers with geocode.status " +
      "pending, and the address is geocoded in the background (Census, then Nominatim); a " +
      "facility.updated event follows with the result. Without a time zone, it is looked up from the " +
      `coordinates. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.facilitiesWrite)],
    request: { body: { content: { "application/json": { schema: CreateBody } }, required: true } },
    responses: {
      201: { description: "The new facility", content: { "application/json": { schema: Facility } } },
      400: problemResponse("An invalid field (validation)"),
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/facilities/{id}",
    tags: ["facilities"],
    operationId: "facilities.update",
    summary: "Change a facility",
    description:
      "Only the fields given change; null clears an optional one. A patch that changes nothing writes " +
      `nothing and answers with the facility. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.facilitiesWrite)],
    request: {
      params: FacilityId,
      body: { content: { "application/json": { schema: PatchBody } }, required: true },
    },
    responses: {
      200: {
        description: "The facility as it is now",
        content: { "application/json": { schema: Facility } },
      },
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse(
        "An active terminal is at the facility, so it cannot be archived (facility-in-use), or " +
          "idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  write,
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/facilities/{id}",
    tags: ["facilities"],
    operationId: "facilities.delete",
    summary: "Delete a facility",
    description:
      "For a facility created by mistake: one that anything refers to is refused (409 facility-in-use), " +
      `and should be archived instead. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.facilitiesDelete)],
    request: { params: FacilityId },
    responses: {
      204: { description: "Deleted" },
      404: missing,
      409: problemResponse("Something refers to the facility (facility-in-use), or idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  remove,
);

const geocodeRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/facilities/{id}/geocode",
    tags: ["facilities"],
    operationId: "facilities.geocode",
    summary: "Geocode a facility's address again",
    description:
      "Forgets the coordinates, whether geocoded or set by hand, and queues a geocode of the address: " +
      "for an address no geocoder matched (not_found), one whose geocoding gave up (failed), or one placed " +
      "wrong. A time zone set by hand stays. Answers with the facility, geocode.status pending; a " +
      `facility.updated event follows with the result. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.facilitiesWrite)],
    request: { params: FacilityId },
    responses: {
      202: {
        description: "The facility, waiting to be geocoded",
        content: { "application/json": { schema: Facility } },
      },
      404: missing,
      409: problemResponse("idempotency-in-progress"),
      ...keyResponses,
    },
  }),
  write,
);

const noSuchFacility = () => notFound("Facility not found");

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};

// The caller's authority now, judged first in the write's transaction: in
// built-in mode its scopes cut down to its account's entitlement, so a caller
// disabled or demoted since its token was minted is refused at once.
const authorityFor = (deps: AppDeps, c: Context<PrincipalEnv>, p: SignedIn, scope: Scope) => ({
  config: { isolationLevel: "read committed" } as const,
  current: async (tx: Tx) => {
    const current = await currentAuthority(tx, deps.builtin, p);
    assertStillHolds(current, scope, c.get("scopePrefix"));
    return current;
  },
});

// The id in its one spelling, or null when it cannot be a facility's.
const idOf = (given: string) => (UUID_RE.test(given) ? given.toLowerCase() : null);

type FacilityBody = z.infer<typeof Facility>;
const contactsOf = (list: z.infer<typeof contacts> | undefined): FacilityContact[] | undefined =>
  list?.map((c) => Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)));

export function mountFacilityRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, offset, total, cursor, sort, archived, q, state, tag } = c.req.valid("query");
    const rows = await listFacilities(deps.db, {
      limit,
      offset,
      total,
      archived,
      q,
      state,
      tag,
      ...placeOf({ cursor, sort }),
    });
    const { items, ...more } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentFacility(p, row) as FacilityBody), ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadFacility(p) ? await findFacility(deps.db, id) : undefined;
    if (!row) throw noSuchFacility();
    return c.json(presentFacility(p, row) as FacilityBody, 200);
  });

  app.openapi(createFacilityRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.facilitiesWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/facilities",
      async (tx, current) => {
        const row = await createFacility(tx, current, { ...input, contacts: contactsOf(input.contacts) });
        return { status: 201, body: presentFacility(current, row) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return c.json(body as FacilityBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.facilitiesWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/facilities/${id}`,
      async (tx, current) => {
        const row =
          id === null
            ? undefined
            : await updateFacility(tx, current, id, { ...patch, contacts: contactsOf(patch.contacts) });
        if (!row) throw noSuchFacility();
        return { status: 200, body: presentFacility(current, row) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return c.json(body as FacilityBody, status as 200);
  });

  app.openapi(geocodeRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, SCOPE.facilitiesWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      id === null ? c.req.path : `/v1/facilities/${id}/geocode`,
      async (tx, current) => {
        const row = id === null ? undefined : await regeocodeFacility(tx, current, id);
        if (!row) throw noSuchFacility();
        return { status: 202, body: presentFacility(current, row) };
      },
      authority.config,
      authority.current,
    );
    deps.jobs?.wake();
    return c.json(body as FacilityBody, status as 202);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const authority = authorityFor(deps, c, p, SCOPE.facilitiesDelete);
    await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "DELETE",
      id === null ? c.req.path : `/v1/facilities/${id}`,
      async (tx, current) => {
        if (id === null || !(await deleteFacility(tx, current, id))) throw noSuchFacility();
        return { status: 204, body: {} };
      },
      authority.config,
      authority.current,
    );
    return c.body(null, 204);
  });
}
