import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn } from "../core/auth/principal.js";
import { covers, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { AXLE_COUNT_SOURCES, AXLE_GROUP_KINDS, EXPENSE_PAYERS, SCALE_KINDS } from "../db/schema/index.js";
import { findDocument } from "../documents/store.js";
import { caller, IDEMPOTENT, idField, idOf, keyResponses, optionalLine, regionCode } from "../fleet/http.js";
import { multiLine, problemResponse, singleLine } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { forbidden, insufficientScope, notFound } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadDocument } from "../policy/documents.js";
import { canReadExpense, ownDriverOf } from "../policy/expenses.js";
import {
  canReadTicket,
  mayChangeTicket,
  ownTicketWriter,
  presentTicket,
  presentTicketDetail,
  ticketListFilter,
} from "../policy/scaleTickets.js";
import {
  createScaleTicket,
  findScaleTicket,
  listScaleTickets,
  type ScaleTicketRecord,
  type TicketWriter,
  updateScaleTicket,
  voidScaleTicket,
  withDetail,
} from "./store.js";

// Scale tickets over HTTP (decisions SC1 to SC14): enter, read, list, correct
// and void. Each answer says whether the weights are within federal limits and
// what to move when they are not.

const instant = z
  .string()
  .datetime({ offset: true })
  .refine((v) => new Date(v).getUTCFullYear() >= 2000, "must be 2000 or later");
const twoPlaces = (n: number) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6;
const pounds = (max: number) => z.number().int().min(1).max(max);
const feet = (max: number) => z.number().positive().max(max);

const AxleGroup = z
  .object({
    kind: z.enum(AXLE_GROUP_KINDS),
    axles: z.number().int(),
    axlesFrom: z.enum(AXLE_COUNT_SOURCES).openapi({
      description: "given on the ticket, from the truck's record, or assumed: the usual number for its kind",
    }),
    weightLbs: z.number().int(),
    spreadFeet: z.number().nullable().openapi({ description: "First axle to last axle of the group" }),
    gapFeet: z
      .number()
      .nullable()
      .openapi({ description: "Last axle of the group before to this group's first" }),
  })
  .openapi("ScaleTicketAxleGroup");

const Weights = z
  .object({
    verdict: z.enum(["over", "within", "incomplete"]).openapi({
      description:
        "over: a weight is over a federal limit. within: every weight is within the limits checked (see " +
        "notChecked). incomplete: nothing is over, but axle weights or a group's spread are missing",
    }),
    checks: z.array(
      z.object({
        scope: z.enum(["group", "bridge", "gross"]).openapi({
          description: "One axle group, consecutive groups together (the bridge formula), or the whole truck",
        }),
        from: z.number().int().nullable().openapi({ description: "Index of the first group in axleGroups" }),
        to: z.number().int().nullable(),
        weightLbs: z.number().int(),
        limitLbs: z.number().int(),
        overLbs: z.number().int().openapi({ description: "0 when within" }),
      }),
    ),
    notChecked: z.array(z.enum(["axle_weights", "axle_count", "group_spread", "bridge"])).openapi({
      description:
        "What could not be checked: axle weights not given; a group over 20,000 lb whose number of axles is only " +
        "assumed (send axles); the limit of three or more axles without " +
        "spreadFeet; the bridge formula, wholly or partly, without spreadFeet and gapFeet",
    }),
    advice: z
      .object({
        action: z.enum(["slide_tandems_forward", "slide_tandems_back", "remove_weight", "reload"]).openapi({
          description:
            "slide_tandems_forward moves weight from the drives to the trailer's tandems, _back the other way. " +
            "remove_weight: the gross is over, or more than its axle distances allow. reload: sliding the tandems does not put it right",
        }),
        minLbs: z.number().int().optional(),
        maxLbs: z
          .number()
          .int()
          .optional()
          .openapi({ description: "More than this puts the other end over" }),
        holes: z
          .object({ fourInch: z.number().int().nullable(), sixInch: z.number().int().nullable() })
          .optional()
          .openapi({
            description:
              "About how many holes, by hole spacing: a rule of thumb (250 lb a 4-inch hole, 400 lb a 6-inch); " +
              "weigh again. Null when no whole number fits",
          }),
      })
      .nullable(),
    checkSteerRating: z.boolean().openapi({
      description: "The steer axle is over 12,000 lb: check the tire and axle ratings, often under the limit",
    }),
    notice: z.string().openapi({ description: "What this check leaves out" }),
  })
  .openapi("ScaleTicketWeights");

const base = {
  id: z.string(),
  truckId: z.string(),
  trailerIds: z.array(z.string()).openapi({ description: "Front to back" }),
  driverId: z.string().nullable(),
  tripId: z.string().nullable(),
  weighedAt: z.string().datetime(),
  loaded: z.boolean(),
  scaleKind: z.enum(SCALE_KINDS),
  scaleCompany: z.string().nullable(),
  scaleNumber: z.string().nullable(),
  ticketNumber: z.string().nullable(),
  city: z.string().nullable(),
  state: z.string().nullable(),
  grossLbs: z.number().int(),
  axleGroups: z
    .array(AxleGroup)
    .openapi({ description: "Front to back; empty when only the gross is known" }),
  weights: Weights,
  reweighOfId: z.string().nullable().openapi({ description: "The ticket this one weighed again" }),
  reweighedById: z.string().nullable().openapi({ description: "The later ticket that replaces this one" }),
  expenseId: z.string().nullable().openapi({ description: "The scale fee on the expense ledger" }),
  notes: z.string().nullable(),
  documentIds: z.array(z.string()),
  voided: z.object({ reason: z.string(), at: z.string().datetime(), by: z.string() }).nullable(),
  createdBy: z.string(),
  onBehalfOf: z
    .array(z.string())
    .nullable()
    .openapi({ description: "A truck device's entry: the drivers seated when it was weighed" }),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
};
const ScaleTicket = z.object(base).openapi("ScaleTicket");
const ScaleTicketDetail = z
  .object({
    ...base,
    cargo: z
      .object({
        weightLbs: z.number().int(),
        emptyTicketId: z.string().nullable().openapi({ description: "Null unless the caller may read it" }),
        emptyWeighedAt: z.string().datetime().nullable(),
      })
      .nullable()
      .openapi({
        description:
          "The gross less the latest empty weighing of the same truck and trailers in the year before. Fuel " +
          "burned or bought since moves it by some hundred pounds",
      }),
    declaredLbs: z.number().int().nullable().optional().openapi({
      description: "The weight on the loads aboard when weighed; null when it can't be told. With loads:read",
    }),
    overweightPermitIds: z
      .array(z.string())
      .optional()
      .openapi({
        description:
          "Over: oversize/overweight permits in force that day for the truck, trailers or trip; read them for the " +
          "weights they allow. With compliance:read",
      }),
  })
  .openapi("ScaleTicketDetail");

const AxleGroupInput = z
  .object({
    kind: z.enum(AXLE_GROUP_KINDS),
    axles: z
      .number()
      .int()
      .min(1)
      .max(6)
      .optional()
      .openapi({
        description:
          "Left out: 1 for steer, the truck record's other axles (else 2) for drive, 2 for trailer. A single " +
          "drive axle or a tridem must be given, and each of several trailer groups",
      }),
    weightLbs: pounds(200_000),
    spreadFeet: feet(60).nullable().optional().openapi({
      description: "First axle to last of the group. Give it for a spread axle (over 8 feet) or a tridem",
    }),
    gapFeet: feet(100).nullable().optional().openapi({
      description:
        "Last axle of the group before to this one's first; with spreads, the bridge formula is checked",
    }),
  })
  .strict()
  .openapi("ScaleTicketAxleGroupInput");

const shapes = {
  truckId: idField,
  driverId: idField.nullable().openapi({ description: "scale-tickets:write only" }),
  tripId: idField.nullable(),
  trailerIds: z
    .array(idField)
    .max(3)
    .refine((ids) => new Set(ids).size === ids.length, "each trailer once")
    .openapi({ description: "Front to back; empty for a bobtail" }),
  weighedAt: instant,
  loaded: z
    .boolean()
    .openapi({ description: "false: weighed empty, which gives later tickets their cargo weight" }),
  scaleKind: z.enum(SCALE_KINDS).openapi({
    description:
      "public (a certified scale open to anyone), shipper, enforcement (a weigh station), onboard, other",
  }),
  scaleCompany: optionalLine(200).openapi({ description: "Such as CAT Scale" }),
  scaleNumber: optionalLine(50),
  ticketNumber: optionalLine(100),
  city: optionalLine(100),
  state: regionCode,
  grossLbs: pounds(400_000),
  axleGroups: z
    .array(AxleGroupInput)
    .max(8)
    .openapi({ description: "Every group, front to back; they must add up to the gross within 2%" }),
  reweighOfId: idField
    .nullable()
    .openapi({ description: "The earlier ticket of this truck, once put right" }),
  expenseId: idField.nullable().openapi({ description: "A scale expense already recorded" }),
  notes: multiLine(2000).nullable(),
  documentIds: z
    .array(idField)
    .max(20)
    .openapi({ description: "The ticket's photo (R24 documents the caller can read); replaces the list" }),
};

const optional = {
  truckId: shapes.truckId.optional(),
  driverId: shapes.driverId.optional(),
  tripId: shapes.tripId.optional(),
  trailerIds: shapes.trailerIds.optional(),
  weighedAt: shapes.weighedAt.optional(),
  loaded: shapes.loaded.optional(),
  scaleKind: shapes.scaleKind.optional(),
  scaleCompany: shapes.scaleCompany.optional(),
  scaleNumber: shapes.scaleNumber.optional(),
  ticketNumber: shapes.ticketNumber.optional(),
  city: shapes.city.optional(),
  state: shapes.state.optional(),
  grossLbs: shapes.grossLbs.optional(),
  axleGroups: shapes.axleGroups.optional(),
  reweighOfId: shapes.reweighOfId.optional(),
  expenseId: shapes.expenseId.optional(),
  notes: shapes.notes.optional(),
  documentIds: shapes.documentIds.optional(),
};

const CreateBody = z
  .object({
    ...optional,
    fee: z
      .object({
        amount: z.number().positive().max(10_000).refine(twoPlaces, "at most two decimal places"),
        paidBy: z.enum(EXPENSE_PAYERS),
      })
      .strict()
      .optional()
      .openapi({
        description:
          "Also records what the weighing cost as a scale expense, with the same documents. Needs " +
          "expenses:write or expenses:write:self; a truck device holds neither",
      }),
  })
  .strict()
  .openapi("ScaleTicketCreate");
const PatchBody = z.object(optional).strict().openapi("ScaleTicketPatch");
const VoidBody = z
  .object({ reason: singleLine(500) })
  .strict()
  .openapi("ScaleTicketVoid");

const bool = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const ListQuery = listParamsSchema.extend({
  truckId: idField.optional(),
  trailerId: idField.optional(),
  driverId: idField.optional(),
  tripId: idField.optional(),
  loadId: idField.optional().openapi({ description: "Tickets of the trips carrying this load" }),
  loaded: bool,
  voided: bool.openapi({ description: "true: only voided tickets, which are left out otherwise" }),
  from: instant.optional().openapi({ description: "Weighed at or after" }),
  to: instant.optional().openapi({ description: "Weighed at or before" }),
});
const Id = z.object({ id: z.string() });

const json = <T extends z.ZodTypeAny>(schema: T) => ({ "application/json": { schema } });
const scoped = (...scopes: Scope[]) => ({ kind: "scoped", scopes }) as const;
const reads = [SCOPE.scaleTicketsRead, SCOPE.scaleTicketsReadSelf] as const;
const writes = [SCOPE.scaleTicketsWrite, SCOPE.scaleTicketsWriteSelf] as const;
const missing = problemResponse("No such ticket, or not one of the caller's (not-found)");
const badLink = problemResponse(
  "A truck, trailer, trip, driver, expense, document or ticket that does not exist or is not the caller's " +
    "(link-unavailable), or the Idempotency-Key was used for another request (idempotency-mismatch)",
);

const createTicketRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/scale-tickets",
    tags: ["scale tickets"],
    operationId: "scaleTickets.create",
    summary: "Enter a scale ticket and check its weights",
    description:
      "Answers at once whether the truck is within federal limits and, if not, what to move. The trip, truck, " +
      "driver and trailers fill in from the moment it was weighed (now when weighedAt is left out). " +
      "scale-tickets:write:self enters the caller's own: a driver's trips and trucks, or a truck device's truck. " +
      `A truck weighed over in the last day notifies the office (scale_ticket.overweight). ${IDEMPOTENT}`,
    middleware: [requireScope(...writes)],
    request: { body: { content: json(CreateBody), required: true } },
    responses: {
      201: { description: "The ticket", content: json(ScaleTicketDetail) },
      400: problemResponse(
        "An invalid field, weights that don't add up, or no truck to be found (validation)",
      ),
      403: problemResponse(
        "driverId without scale-tickets:write, or a fee without expenses:write (insufficient_scope)",
      ),
      409: problemResponse(
        "This ticket number is already entered (scale-ticket-exists), the ticket weighed again is voided or was " +
          "weighed again already (scale-ticket-state), or idempotency-in-progress",
      ),
      429: problemResponse(
        "A driver or truck device made 30 in the last hour, or too many writes (too-many-requests); wait Retry-After seconds",
      ),
      ...keyResponses,
      422: badLink,
    },
  }),
  scoped(...writes),
);

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/scale-tickets",
    tags: ["scale tickets"],
    operationId: "scaleTickets.list",
    summary: "List scale tickets, oldest entered first",
    middleware: [requireScope(...reads)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Tickets",
        content: json(z.object({ items: z.array(ScaleTicket), nextCursor: z.string().nullable() })),
      },
      400: problemResponse("A bad filter (validation) or cursor (invalid-cursor)"),
    },
  }),
  scoped(...reads),
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/scale-tickets/{id}",
    tags: ["scale tickets"],
    operationId: "scaleTickets.get",
    summary: "Read a scale ticket",
    middleware: [requireScope(...reads)],
    request: { params: Id },
    responses: {
      200: { description: "The ticket", content: json(ScaleTicketDetail) },
      404: missing,
    },
  }),
  scoped(...reads),
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/scale-tickets/{id}",
    tags: ["scale tickets"],
    operationId: "scaleTickets.update",
    summary: "Correct a scale ticket",
    description:
      "Changes the fields named and no others; lists are replaced whole. scale-tickets:write:self corrects a " +
      `ticket the caller entered, for 24 hours after. ${IDEMPOTENT}`,
    middleware: [requireScope(...writes)],
    request: { params: Id, body: { content: json(PatchBody), required: true } },
    responses: {
      200: { description: "The ticket as it is now", content: json(ScaleTicketDetail) },
      400: problemResponse("An invalid field, or weights that don't add up (validation)"),
      403: problemResponse(
        "Not the caller's to change, or no longer (forbidden), or driverId (insufficient_scope)",
      ),
      404: missing,
      409: problemResponse(
        "Voided (scale-ticket-state), scale-ticket-exists, a change that takes its papers off a load with a live invoice (document-in-use), or idempotency-in-progress",
      ),
      ...keyResponses,
      422: badLink,
    },
  }),
  scoped(...writes),
);

const voidRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/scale-tickets/{id}/void",
    tags: ["scale tickets"],
    operationId: "scaleTickets.void",
    summary: "Void a scale ticket",
    description:
      "It stays, voided, and counts for nothing. Its fee stays on the expense ledger. A voided ticket is left as " +
      `it is; one that was weighed again is refused until that one is voided. ${IDEMPOTENT}`,
    middleware: [requireScope(...writes)],
    request: { params: Id, body: { content: json(VoidBody), required: true } },
    responses: {
      200: { description: "The ticket as it is now", content: json(ScaleTicketDetail) },
      400: problemResponse("No reason (validation)"),
      403: problemResponse("Not the caller's to void, or no longer (forbidden)"),
      404: missing,
      409: problemResponse(
        "A later ticket weighed it again (scale-ticket-state), a photo an invoiced load's customer requires (document-in-use), or idempotency-in-progress",
      ),
      ...keyResponses,
    },
  }),
  scoped(...writes),
);

type DetailBody = z.infer<typeof ScaleTicketDetail>;
type TicketBody = z.infer<typeof ScaleTicket>;
const noSuchTicket = () => notFound("Scale ticket not found");

function writerOf(c: Context<PrincipalEnv>, current: SignedIn, input: { driverId?: unknown }): TicketWriter {
  const prefix = c.get("scopePrefix");
  const own = ownTicketWriter(current);
  // No reach, or a driver account linked to no driver.
  if (own === undefined || (own !== null && input.driverId !== undefined)) {
    throw insufficientScope(SCOPE.scaleTicketsWrite, prefix);
  }
  const mayAttach = async (tx: Tx, documentId: string) => {
    const doc = await findDocument(tx, documentId);
    return doc !== undefined && (await canReadDocument(tx, current, doc));
  };
  return {
    actor: current,
    own,
    mayAttach,
    mayRead: (row) => own === null || canReadTicket(current, row),
    mayLinkExpense: (row) => canReadExpense(current, row),
    expenseWriter: () => {
      const ownDriverId = ownDriverOf(current);
      if (ownDriverId === undefined) {
        throw insufficientScope(SCOPE.expensesWrite, prefix, [SCOPE.expensesWriteSelf]);
      }
      return { actor: current, ownDriverId, mayAttach };
    },
  };
}

const withTime = <T extends { weighedAt?: string | undefined }>({ weighedAt, ...rest }: T) => ({
  ...rest,
  ...(weighedAt === undefined ? {} : { weighedAt: new Date(weighedAt) }),
});

export function mountScaleTicketRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const run = async (
    c: Context<PrincipalEnv>,
    method: string,
    status: 200 | 201,
    work: (tx: Tx, current: SignedIn) => Promise<ScaleTicketRecord | undefined>,
  ) => {
    const { body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      caller(c),
      method,
      c.req.path,
      async (tx, current) => {
        const row = await work(tx, current);
        if (!row) throw noSuchTicket();
        return { status, body: presentTicketDetail(current, await withDetail(tx, row)) };
      },
      { isolationLevel: "read committed" },
      // The caller's authority now, holding either write scope.
      async (tx: Tx) => {
        const current = await currentAuthority(tx, deps.builtin, caller(c));
        if (!writes.some((s) => covers(current.scopes, s))) {
          throw insufficientScope(writes[0], c.get("scopePrefix"), writes.slice(1));
        }
        return current;
      },
    );
    return body as DetailBody;
  };

  // A ticket outside the caller's reach is not there; one it reaches but may
  // not change is refused.
  const changeable = async (tx: Tx, current: SignedIn, id: string | null) => {
    const row = id ? await findScaleTicket(tx, id) : undefined;
    const may = row && mayChangeTicket(current, row);
    if (!row || (!may && !canReadTicket(current, row))) throw noSuchTicket();
    if (!may) throw forbidden("Only a ticket you entered yourself, and for 24 hours after");
    return row.id;
  };

  app.openapi(createTicketRoute, async (c) => {
    const input = c.req.valid("json");
    const body = await run(c, "POST", 201, (tx, current) =>
      createScaleTicket(tx, writerOf(c, current, input), withTime(input)),
    );
    deps.jobs?.wake();
    return c.json(body, 201);
  });

  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { cursor, from, to, ...q } = c.req.valid("query");
    const rows = await listScaleTickets(deps.db, {
      ...q,
      own: ticketListFilter(deps.db, p),
      ...(from ? { from: new Date(from) } : {}),
      ...(to ? { to: new Date(to) } : {}),
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, q.limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentTicket(p, row) as TicketBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id ? await findScaleTicket(deps.db, id) : undefined;
    if (!row || !canReadTicket(p, row)) throw noSuchTicket();
    return c.json(presentTicketDetail(p, await withDetail(deps.db, row)) as DetailBody, 200);
  });

  app.openapi(updateRoute, async (c) => {
    const patch = c.req.valid("json");
    const given = idOf(c.req.valid("param").id);
    const body = await run(c, "PATCH", 200, async (tx, current) => {
      const id = await changeable(tx, current, given);
      return updateScaleTicket(tx, writerOf(c, current, patch), id, withTime(patch));
    });
    deps.jobs?.wake();
    return c.json(body, 200);
  });

  app.openapi(voidRoute, async (c) => {
    const { reason } = c.req.valid("json");
    const given = idOf(c.req.valid("param").id);
    const body = await run(c, "POST", 200, async (tx, current) =>
      voidScaleTicket(tx, current, await changeable(tx, current, given), reason),
    );
    return c.json(body, 200);
  });
}
