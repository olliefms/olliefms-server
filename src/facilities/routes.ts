import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import type { FacilityContact } from "../db/schema/index.js";
import { archivedFilter, multiLine, problemResponse, singleLine, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { notFound } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadFacility, presentFacility } from "../policy/facilities.js";
import { createFacility, deleteFacility, findFacility, listFacilities, updateFacility } from "./store.js";

// Facilities over HTTP: list, read, create, update and delete. Coordinates are
// set by hand for now; geocoding an address comes later. A facility no longer
// used is archived; delete is for one created by mistake.

const Contact = z
  .object({
    name: singleLine(200).optional(),
    role: singleLine(100).optional(),
    phone: singleLine(50).optional(),
    email: singleLine(320).optional(),
    notes: multiLine(2000)
      .optional()
      .transform((s) => s ?? undefined),
  })
  .strict()
  .refine((c) => Object.values(c).some((v) => v !== undefined), "a contact needs at least one field")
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

const Facility = z
  .object({
    id: z.string(),
    name: z.string(),
    address: Address,
    lat: z.number().nullable(),
    lng: z.number().nullable(),
    timezone: z.string().nullable().openapi({ description: "An IANA time zone name" }),
    notes: z.string().nullable(),
    tags: z.array(z.string()),
    contacts: z.array(
      z.object({
        name: z.string().optional(),
        role: z.string().optional(),
        phone: z.string().optional(),
        email: z.string().optional(),
        notes: z.string().optional(),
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
const lng = z.number().min(-180).max(180);
const tags = z
  .array(singleLine(64))
  .max(50)
  .transform((list) => [...new Set(list.map((t) => t.toLowerCase()))])
  .openapi({ description: "Stored lowercase, each once, in the order given" });
const contacts = z.array(Contact).max(50);
const notes = multiLine(10_000).nullable();

const COORDINATES = "lat and lng are given together or not at all";
const paired = (b: { lat?: number | null | undefined; lng?: number | null | undefined }) =>
  (b.lat === undefined) === (b.lng === undefined) && (b.lat === null) === (b.lng === null);

const CreateBody = z
  .object({
    name: singleLine(200),
    address: AddressInput,
    lat: lat.optional(),
    lng: lng.optional(),
    timezone: timeZone.nullable().optional(),
    notes: notes.optional(),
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
        "Replaces the whole address. A changed address without lat and lng clears the coordinates.",
    }),
    lat: lat.nullable().optional(),
    lng: lng.nullable().optional(),
    timezone: timeZone.nullable().optional(),
    notes: notes.optional(),
    tags: tags.optional().openapi({ description: "Replaces the list" }),
    contacts: contacts.optional().openapi({ description: "Replaces the list" }),
    archived: z.boolean().optional().openapi({ description: "true archives it, false restores it" }),
  })
  .strict()
  .refine(paired, { message: `${COORDINATES}; null for both clears them`, path: ["lat"] })
  .openapi("FacilityPatch");

const ListQuery = listParamsSchema.extend({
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
            schema: z.object({ items: z.array(Facility), nextCursor: z.string().nullable() }),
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
    description: `Coordinates are optional and set by hand; nothing geocodes the address yet. ${IDEMPOTENT}`,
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
    const { limit, cursor, archived, q, state, tag } = c.req.valid("query");
    const rows = await listFacilities(deps.db, {
      limit,
      archived,
      q,
      state,
      tag,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentFacility(p, row) as FacilityBody), nextCursor }, 200);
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
    return c.json(body as FacilityBody, status as 200);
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
