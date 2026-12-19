import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { SCOPE, type Scope } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { archivedFilter, multiLine, problemResponse, singleLine, timeZone } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, listParamsSchema, page } from "../http/pagination.js";
import { payloadTooLargeResponse } from "../http/problemResponses.js";
import { notFound } from "../http/problems.js";
import { UUID_RE } from "../ids.js";
import { PayRatesPatchSchema, PayRatesSchema } from "../pay/rates.js";
import { classifyRoute } from "../policy/credentials.js";
import { canReadTerminal, presentTerminal } from "../policy/terminals.js";
import { PaySchedule } from "../settlements/routes.js";
import { createTerminal, findTerminal, listTerminals, updateTerminal } from "./store.js";

// Terminals over HTTP: list, read, create and update. There is no delete: a
// terminal no longer used is archived. Exactly one terminal is the default once
// any exists (docs/STATE_MACHINES.md, Terminal).

const Terminal = z
  .object({
    id: z.string(),
    name: z.string(),
    facilityId: z.string().nullable().openapi({ description: "The facility the terminal is at, when set" }),
    timezone: z.string().openapi({
      description:
        "An IANA time zone name. Pay periods follow it. At a facility that has a time zone, it is the facility's.",
    }),
    notes: z.string().nullable(),
    payRates: PayRatesSchema.optional().openapi({
      description:
        "The pay rates of drivers based here, where a driver sets none of their own. Shown with pay:read only.",
    }),
    paySchedule: PaySchedule.nullable().openapi({
      description:
        "How often drivers based here are settled. Null: the fleet's (GET /v1/settings/pay-schedule)",
    }),
    isDefault: z.boolean().openapi({
      description: "The terminal a new driver or asset gets when none is named. Exactly one once any exists.",
    }),
    archived: z.boolean(),
    archivedAt: z.string().datetime().nullable(),
    createdBy: z.string().openapi({ description: "The principal that created it" }),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .openapi("Terminal");

const name = singleLine(200).openapi({ description: "Unique among terminals, ignoring case" });
const facilityId = z
  .string()
  .regex(UUID_RE)
  .transform((id) => id.toLowerCase())
  .nullable()
  .openapi({ description: "An active facility's id (409 facility-unavailable otherwise)" });
const notes = multiLine(10_000).nullable();

const CreateBody = z
  .object({
    name,
    facilityId: facilityId.optional(),
    timezone: timeZone.optional().openapi({
      description:
        "Required unless the facility has a time zone, which the terminal then takes; one that differs is " +
        "409 timezone-mismatch",
    }),
    notes: notes.optional(),
    isDefault: z.boolean().optional().openapi({
      description: "Make it the default. The first terminal is the default whatever this says.",
    }),
    payRates: PayRatesPatchSchema.optional().openapi({
      description: "Needs pay:write as well (403 insufficient_scope otherwise). Only the rates given change.",
    }),
    paySchedule: PaySchedule.nullable().optional().openapi({
      description: "Needs driver-settlements:write as well (403 insufficient_scope otherwise).",
    }),
  })
  .strict()
  .openapi("TerminalCreate");

const PatchBody = z
  .object({
    name: name.optional(),
    facilityId: facilityId.optional(),
    timezone: timeZone.optional().openapi({
      description: "Refused (409 timezone-mismatch) when it differs from the facility's time zone",
    }),
    notes: notes.optional(),
    isDefault: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true makes it the default, and the one that was stops being it. false is refused on the default " +
          "(409 default-terminal): make another the default instead.",
      }),
    archived: z
      .boolean()
      .optional()
      .openapi({
        description:
          "true archives it, false restores it. The default terminal cannot be archived, nor one that active " +
          "drivers, trucks or trailers are based at (409 terminal-in-use).",
      }),
    payRates: PayRatesPatchSchema.optional().openapi({
      description: "Needs pay:write as well (403 insufficient_scope otherwise). Only the rates given change.",
    }),
    paySchedule: PaySchedule.nullable().optional().openapi({
      description: "Needs driver-settlements:write as well (403 insufficient_scope otherwise).",
    }),
  })
  .strict()
  .openapi("TerminalPatch");

const ListQuery = listParamsSchema.extend({ archived: archivedFilter });
const TerminalId = z.object({ id: z.string() });

const read = { kind: "scoped", scopes: [SCOPE.terminalsRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.terminalsWrite] } as const;
const missing = problemResponse("No such terminal (not-found)");
const IDEMPOTENT = "Accepts Idempotency-Key.";

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/terminals",
    tags: ["terminals"],
    operationId: "terminals.list",
    summary: "List terminals, oldest first",
    middleware: [requireScope(SCOPE.terminalsRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Terminals",
        content: {
          "application/json": {
            schema: z.object({ items: z.array(Terminal), nextCursor: z.string().nullable() }),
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
    path: "/v1/terminals/{id}",
    tags: ["terminals"],
    operationId: "terminals.get",
    summary: "Read one terminal",
    middleware: [requireScope(SCOPE.terminalsRead)],
    request: { params: TerminalId },
    responses: {
      200: { description: "The terminal", content: { "application/json": { schema: Terminal } } },
      404: missing,
    },
  }),
  read,
);

const createTerminalRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/terminals",
    tags: ["terminals"],
    operationId: "terminals.create",
    summary: "Create a terminal",
    description: `The first terminal becomes the default. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.terminalsWrite)],
    request: { body: { content: { "application/json": { schema: CreateBody } }, required: true } },
    responses: {
      201: { description: "The new terminal", content: { "application/json": { schema: Terminal } } },
      400: problemResponse("An invalid field (validation)"),
      409: problemResponse(
        "Another terminal has the name (name-taken), the facility is missing or archived " +
          "(facility-unavailable), the time zone differs from the facility's (timezone-mismatch), or " +
          "idempotency-in-progress",
      ),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
    },
  }),
  write,
);

const updateRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/terminals/{id}",
    tags: ["terminals"],
    operationId: "terminals.update",
    summary: "Change a terminal",
    description:
      "Only the fields given change; null clears an optional one. A patch that changes nothing writes " +
      `nothing and answers with the terminal. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.terminalsWrite)],
    request: {
      params: TerminalId,
      body: { content: { "application/json": { schema: PatchBody } }, required: true },
    },
    responses: {
      200: {
        description: "The terminal as it is now",
        content: { "application/json": { schema: Terminal } },
      },
      400: problemResponse("An invalid field (validation)"),
      404: missing,
      409: problemResponse(
        "Another terminal has the name (name-taken), the change would leave no default or archive the " +
          "default (default-terminal), active drivers or assets are based at it (terminal-in-use), the facility is missing or archived (facility-unavailable), the time " +
          "zone differs from the facility's (timezone-mismatch), or idempotency-in-progress",
      ),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
    },
  }),
  write,
);

const noSuchTerminal = () => notFound("Terminal not found");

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

// The id in its one spelling, or null when it cannot be a terminal's.
const idOf = (given: string) => (UUID_RE.test(given) ? given.toLowerCase() : null);

type TerminalBody = z.infer<typeof Terminal>;

export function mountTerminalRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, archived } = c.req.valid("query");
    const rows = await listTerminals(deps.db, {
      limit,
      archived,
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return c.json({ items: items.map((row) => presentTerminal(p, row) as TerminalBody), nextCursor }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const row = id && canReadTerminal(p) ? await findTerminal(deps.db, id) : undefined;
    if (!row) throw noSuchTerminal();
    return c.json(presentTerminal(p, row) as TerminalBody, 200);
  });

  app.openapi(createTerminalRoute, async (c) => {
    const p = caller(c);
    const input = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.terminalsWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      "/v1/terminals",
      async (tx, current) => {
        if (input.payRates) assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        if (input.paySchedule !== undefined)
          assertStillHolds(current, SCOPE.driverSettlementsWrite, c.get("scopePrefix"));
        const row = await createTerminal(tx, current, input);
        return { status: 201, body: presentTerminal(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as TerminalBody, status as 201);
  });

  app.openapi(updateRoute, async (c) => {
    const p = caller(c);
    const id = idOf(c.req.valid("param").id);
    const patch = c.req.valid("json");
    const authority = authorityFor(deps, c, p, SCOPE.terminalsWrite);
    const { status, body } = await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "PATCH",
      id === null ? c.req.path : `/v1/terminals/${id}`,
      async (tx, current) => {
        if (patch.payRates) assertStillHolds(current, SCOPE.payWrite, c.get("scopePrefix"));
        if (patch.paySchedule !== undefined)
          assertStillHolds(current, SCOPE.driverSettlementsWrite, c.get("scopePrefix"));
        const row = id === null ? undefined : await updateTerminal(tx, current, id, patch);
        if (!row) throw noSuchTerminal();
        return { status: 200, body: presentTerminal(current, row) };
      },
      authority.config,
      authority.current,
    );
    return c.json(body as TerminalBody, status as 200);
  });
}
