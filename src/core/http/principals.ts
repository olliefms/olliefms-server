import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { and, asc, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import type { Context } from "hono";
import type { Db } from "../../db/client.js";
import { adminAudit, type PrincipalStatus, principal as principalTable } from "../../db/schema/index.js";
import { replayOrRun } from "../../http/idempotency.js";
import { countOf, decodeIdCursor, listParamsSchema, page, pageSchema } from "../../http/pagination.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { conflict, deviceRevoked, forbidden, lastOwner, notFound, Problem } from "../../http/problems.js";
import { UUID_RE } from "../../ids.js";
import { classifyRoute } from "../../policy/credentials.js";
import { assertCanSetPrincipalStatus, type Instance, presentPrincipal } from "../../policy/principals.js";
import { assertStillHolds, currentAuthority } from "../auth/authority.js";
import { BUILTIN_ISSUER, builtinIssuerUrl, findPrincipal } from "../auth/directory.js";
import {
  clientIdOf,
  errorCodeOrName,
  type PrincipalEnv,
  requireScope,
  type SignedIn,
  signInRequired,
} from "../auth/principal.js";
import { StatusRefused, setPrincipalStatus } from "../auth/principalStatus.js";
import { matchableIssuers, SENTINEL_ISSUERS } from "../auth/provisioning.js";
import { describeRevoked, NOTHING_REVOKED } from "../auth/revokeUser.js";
import { SCOPE } from "../auth/scopes.js";
import type { AppDeps } from "./deps.js";

// The principal directory over HTTP, in either mode: list, read, disable and
// enable. Creating and relinking principals is the host CLI's.

const KINDS = ["user", "service", "device"] as const;
const STATUSES = ["active", "disabled"] as const;

const LAST_SEEN =
  "When the principal's credential was last accepted on an API request, to within five minutes. Null: not " +
  "since the server began recording it, so for a new account never";

const Principal = z.object({
  id: z.string(),
  kind: z.enum(KINDS),
  issuer: z
    .string()
    .nullable()
    .openapi({
      description:
        "The identity provider's URL; for a built-in account in built-in mode, the built-in issuer's URL. " +
        "Null for a device, for an unlinked principal, and for a built-in account while an external " +
        "provider is trusted.",
    }),
  subject: z.string().nullable().openapi({ description: "Null for an unlinked principal" }),
  status: z.enum(STATUSES),
  displayName: z.string(),
  username: z.string().nullable(),
  name: z.string().nullable(),
  email: z.string().nullable(),
  emailVerified: z.boolean(),
  orphaned: z.boolean().openapi({
    description:
      "The principal's issuer is not the one the server trusts now, and it is not a device: nothing " +
      "matches it",
  }),
  createdAt: z.string().datetime(),
  lastSeenAt: z.string().datetime().nullable().openapi({ description: LAST_SEEN }),
});

const ListQuery = listParamsSchema.extend({
  status: z.enum(STATUSES).optional(),
  kind: z.enum(KINDS).optional(),
  orphaned: z.enum(["true", "false"]).optional(),
  issuer: z
    .string()
    .max(2048)
    // The database's text cannot hold a NUL.
    .regex(/^[^\0]*$/)
    .optional()
    .openapi({ description: "An issuer URL, matched exactly" }),
});

// Any string: one that is not a principal id is a 404.
const PrincipalId = z.object({ id: z.string() });

const problemResponse = (description: string) => ({
  description,
  content: {
    "application/problem+json": {
      schema: z.object({
        type: z.string(),
        title: z.string(),
        status: z.number().int(),
        detail: z.string().optional(),
      }),
    },
  },
});
const missing = problemResponse("No such principal (not-found)");

const read = { kind: "scoped", scopes: [SCOPE.usersRead] } as const;
const write = { kind: "scoped", scopes: [SCOPE.usersWrite] } as const;

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/principals",
    tags: ["principals"],
    operationId: "principals.list",
    summary: "List principals, ordered by id",
    middleware: [requireScope(SCOPE.usersRead)],
    request: { query: ListQuery },
    responses: {
      200: {
        description: "Principals",
        content: {
          "application/json": {
            schema: pageSchema(Principal),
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
    path: "/v1/principals/{id}",
    tags: ["principals"],
    operationId: "principals.get",
    summary: "Read one principal",
    middleware: [requireScope(SCOPE.usersRead)],
    request: { params: PrincipalId },
    responses: {
      200: { description: "The principal", content: { "application/json": { schema: Principal } } },
      404: missing,
    },
  }),
  read,
);

const OWNER_RULE =
  "In built-in mode, a principal whose user holds the owner role also needs system:admin " +
  "(403 insufficient_scope). With an external identity provider there is no owner guard: the server " +
  "cannot know who holds system:admin. Accepts Idempotency-Key.";

const statusRoute = (verb: "disable" | "enable", summary: string, description: string) =>
  createRoute({
    method: "post",
    path: `/v1/principals/{id}/${verb}`,
    tags: ["principals"],
    operationId: `principals.${verb}`,
    summary,
    description,
    middleware: [requireScope(SCOPE.usersWrite)],
    request: { params: PrincipalId },
    responses: {
      200: {
        description: "The principal as it is now, whether or not the call changed it",
        content: { "application/json": { schema: Principal } },
      },
      404: missing,
      409: problemResponse(
        "Refused: device-revoked (enabling a revoked device), cannot_disable_self, last_owner, conflict or " +
          "idempotency-in-progress",
      ),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("The Idempotency-Key was used for another request (idempotency-mismatch)"),
    },
  });

const disableRoute = classifyRoute(
  statusRoute(
    "disable",
    "Disable a principal",
    "Every credential of the principal is refused from its next request, and its streams end within a " +
      "heartbeat. A built-in account is signed out; its user's status is left alone. A " +
      "caller cannot disable its own principal, and the last active owner cannot be disabled (409). " +
      OWNER_RULE,
  ),
  write,
);

const enableRoute = classifyRoute(
  statusRoute(
    "enable",
    "Enable a principal",
    "Sets the principal active, signing a disabled built-in account out first. A built-in account whose " +
      "user is disabled is refused (409): enable the user, which enables both. It does not re-enable an " +
      "account disabled at the identity provider. " +
      OWNER_RULE,
  ),
  write,
);

const instanceOf = ({ config }: AppDeps): Instance => ({
  externalIssuer: config.oidc?.issuer ?? null,
  builtinIssuer: builtinIssuerUrl(config),
});

// An exact match on the issuer as shown. A stored marker is not an issuer and
// matches nothing; in built-in mode the built-in issuer's URL means its marker.
function issuerIs(value: string, { externalIssuer, builtinIssuer }: Instance) {
  if ((SENTINEL_ISSUERS as readonly string[]).includes(value)) return sql`false`;
  const builtin = externalIssuer === null && value === builtinIssuer;
  return eq(principalTable.issuer, builtin ? BUILTIN_ISSUER : value);
}

const noSuchPrincipal = () => notFound("Principal not found");
const serviceClientDisabled = () =>
  conflict(
    "This service account's client is disabled or gone; enable both with olliefms idp service-account enable " +
      "or POST /v1/idp/clients/{clientId}/enable",
  );

// A person or a service. A device is refused whatever scopes it holds.
const caller = (c: Context<PrincipalEnv>): Exclude<SignedIn, { kind: "device" }> => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  if (p.kind === "device") throw forbidden("A device credential cannot manage principals");
  return p;
};

function refusalProblem(err: unknown): never {
  if (!(err instanceof StatusRefused)) throw err;
  if (err.refusal === "not-found") throw noSuchPrincipal();
  if (err.refusal === "device-revoked") throw deviceRevoked();
  if (err.refusal === "last-owner") throw lastOwner();
  if (err.refusal === "service-client-disabled") throw serviceClientDisabled();
  if (err.refusal === "user-disabled") {
    throw conflict(
      "This principal's user is disabled; enable both with olliefms user enable or POST /v1/idp/users/{id}/enable",
    );
  }
  throw conflict("The principal changed while this ran; try again");
}

// One disable or enable call, and its one admin_audit row: in the transaction of
// the change, or on its own once a refusal has rolled that back. A replayed
// response writes none, and neither does a failure that is not a refusal. No
// event. The row holds ids, statuses, counts, the credential kind and the
// problem type only.
async function changeStatus(deps: AppDeps, c: Context<PrincipalEnv>, status: PrincipalStatus, given: string) {
  const p = caller(c);
  const id = UUID_RE.test(given) ? given.toLowerCase() : null;
  const verb = status === "disabled" ? "disable" : "enable";
  const command = `principal ${verb}`;
  // What an Idempotency-Key is matched on: one spelling for each principal, so a
  // retry that changes the id's case replays.
  const path = id === null ? c.req.path : `/v1/principals/${id}/${verb}`;
  const detail: Record<string, unknown> = {
    ...(id === null ? {} : { principalId: id }),
    // The kind of credential that acted. Never the credential itself.
    credentialKind: p.kind,
  };
  const record = (store: Pick<Db, "insert">, result: "ok" | "refused", extra = {}) =>
    store.insert(adminAudit).values({
      command,
      target: id,
      osUser: "(api)",
      actorPrincipalId: p.principalId,
      actorClientId: clientIdOf(p),
      result,
      detail: { ...detail, ...extra },
    });
  const instance = instanceOf(deps);
  try {
    return await replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      "POST",
      path,
      async (tx, current) => {
        if (id === null) throw noSuchPrincipal();
        const change = await setPrincipalStatus(tx, {
          principalId: id,
          status,
          // Built-in mode only. buildApp makes sure the module is there.
          owners: instance.externalIssuer === null ? deps.builtin?.owners : undefined,
          prefix: c.get("scopePrefix"),
          locked: (before) => {
            detail.previousStatus = before.status;
          },
          authorize: ({ principal, owner, entitled }) =>
            assertCanSetPrincipalStatus(
              current,
              status,
              { id: principal.id, owner, entitled },
              c.get("scopePrefix"),
            ),
        }).catch(refusalProblem);
        await record(tx, "ok", { revoked: describeRevoked(change.revoked ?? NOTHING_REVOKED) });
        return { status: 200, body: presentPrincipal(current, change.principal, instance) };
      },
      // Owner protection depends on it, and the database default can differ.
      { isolationLevel: "read committed" },
      // The caller's authority now, first: in built-in mode its scopes cut down
      // to its account's entitlement, under the owner lock.
      async (tx) => {
        const current = await currentAuthority(tx, deps.builtin, p);
        assertStillHolds(current, SCOPE.usersWrite, c.get("scopePrefix"));
        return current;
      },
    );
  } catch (err) {
    if (err instanceof Problem) {
      // A refusal whose row cannot be written still answers as the refusal.
      await record(deps.db, "refused", { refusal: err.slug }).catch((failure: unknown) => {
        console.error(
          `admin_audit: the refusal of ${command} was not recorded (${errorCodeOrName(failure)})`,
        );
      });
    }
    throw err;
  }
}

export function mountPrincipalAdmin(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(listRoute, async (c) => {
    const p = caller(c);
    const { limit, cursor, offset, total, status, kind, orphaned, issuer } = c.req.valid("query");
    const instance = instanceOf(deps);
    const matchable = matchableIssuers(instance.externalIssuer);
    const filters = and(
      status ? eq(principalTable.status, status) : undefined,
      kind ? eq(principalTable.kind, kind) : undefined,
      orphaned === "true" ? notInArray(principalTable.issuer, matchable) : undefined,
      orphaned === "false" ? inArray(principalTable.issuer, matchable) : undefined,
      issuer === undefined ? undefined : issuerIs(issuer, instance),
    );
    const rows = await deps.db
      .select()
      .from(principalTable)
      .where(and(filters, cursor ? gt(principalTable.id, decodeIdCursor(cursor).id) : undefined))
      .orderBy(asc(principalTable.id))
      .limit(limit + 1)
      .offset(offset ?? 0);
    const listed = { rows, total: await countOf(deps.db, { limit, total }, principalTable, filters) };
    const { items, ...more } = page(listed, limit, (row) => ({ id: row.id }));
    const presented = items.map((row) => presentPrincipal(p, row, instance));
    return c.json({ items: presented as z.infer<typeof Principal>[], ...more }, 200);
  });

  app.openapi(getRoute, async (c) => {
    const p = caller(c);
    const { id } = c.req.valid("param");
    const row = UUID_RE.test(id) ? await findPrincipal(deps.db, id) : undefined;
    if (!row) throw noSuchPrincipal();
    return c.json(presentPrincipal(p, row, instanceOf(deps)) as z.infer<typeof Principal>, 200);
  });

  for (const [route, status] of [
    [disableRoute, "disabled"],
    [enableRoute, "active"],
  ] as const) {
    app.openapi(route, async (c) => {
      const { body } = await changeStatus(deps, c, status, c.req.valid("param").id);
      return c.json(body as z.infer<typeof Principal>, 200);
    });
  }
}
