import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { UNSAFE_NAME } from "../../cli/args.js";
import type { AuditDraft } from "../../cli/audit.js";
import { refused } from "../../cli/errors.js";
import {
  assertCanManageServiceAccount,
  assertCanRegisterFirstParty,
  assertNotSelf,
  BUILTIN_ISSUER,
  classifyRoute,
  findPrincipalBySubject,
  fromWire,
  isScope,
  type PrincipalEnv,
  requireScope,
  SCOPE,
  type Scope,
} from "../../core/auth/public.js";
import type { Db, Tx } from "../../db/client.js";
import { OAUTH_CLIENT_KINDS } from "../../db/schema/idp.js";
import { decodeIdCursor, listParamsSchema, page } from "../../http/pagination.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { notFound, Problem } from "../../http/problems.js";
import { isClientId } from "../clientMetadata.js";
import {
  AUTH_METHODS,
  type ClientRecord,
  type ClientSpec,
  ClientSpecProblem,
  lockClient,
  pageClients,
  presentClient,
  readClient,
  registerClient,
  removeClient,
  rotateClientSecret,
  setClientDisabled,
  specColumns,
} from "../clients.js";
import { clientScope } from "../clientsFile.js";
import type { IdpDeps } from "../deps.js";
import {
  assertServiceScopes,
  createServiceAccount,
  deleteServiceAccount,
  lockServiceAccount,
  rotateServiceAccountSecret,
  servicePrincipalsOf,
  setServiceAccountStatus,
} from "../serviceAccounts.js";
import { adminCaller, adminChange, judgedRead, problemResponse, refuseIdempotencyKey } from "./common.js";

// The authorization server's clients over HTTP, built-in mode only, as the
// `olliefms idp client` and `idp service-account` commands manage them: every
// route needs system:admin, reads included (a client's registration is the
// instance's configuration). An interactive client registered here uses the
// authorization code grant with PKCE (src/idp/clients.ts); a service account
// (kind "service") uses client_credentials and has a principal of its own,
// changed with it (src/idp/serviceAccounts.ts), and the caller must cover
// every scope it has (assertCanManageServiceAccount). A dynamic or metadata client is
// listed, disabled, enabled and removed here, never created. There is no
// update: remove and add. IDP_CLIENTS_FILE wins at the next boot for a client
// it names, except the disabled flag. A secret is shown once, so the routes
// that answer one refuse Idempotency-Key and answer no-store. Each change is
// audited as the CLI's command, with os_user "(api)" and the caller's
// principal; none writes an event.

const Client = z
  .object({
    clientId: z.string(),
    kind: z.enum(OAUTH_CLIENT_KINDS).openapi({
      description:
        "interactive: registered by an admin for the code flow; service: a service account " +
        "(client_credentials); dynamic: a public client that registered itself (IDP_DCR); metadata: a public client whose id is the " +
        "https address of a document describing it (IDP_CIMD)",
    }),
    name: z.string().nullable(),
    type: z.enum(["public", "confidential"]),
    authMethod: z.string(),
    redirectUris: z.array(z.string()),
    postLogoutRedirectUris: z.array(z.string()),
    scopes: z
      .array(z.string())
      .nullable()
      .openapi({ description: "What the client may ask for, prefixed; null for anything the server offers" }),
    firstParty: z.boolean().openapi({ description: "Consent is not asked for" }),
    status: z.enum(["enabled", "disabled"]),
    createdAt: z.string().datetime().nullable(),
    lastUsedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({ description: "When a token was last issued to it, to the minute; null for never" }),
    principalId: z
      .string()
      .nullable()
      .optional()
      .openapi({ description: "A service account only: its principal, null when it is missing" }),
    principalStatus: z
      .enum(["active", "disabled"])
      .nullable()
      .optional()
      .openapi({ description: "A service account only: its principal's status" }),
    description: z.string().nullable().optional().openapi({ description: "A service account only" }),
  })
  .openapi("IdpClient");

const ClientId = z.object({
  clientId: z
    .string()
    .openapi({ description: "Percent-encoded: a metadata client's id is an https address" }),
});

const uris = z.array(z.string().max(2000)).max(20);
const name = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls");
const InteractiveBody = z
  .object({
    kind: z.literal("interactive").optional().openapi({ description: "Default interactive" }),
    name,
    redirectUris: uris.min(1),
    postLogoutRedirectUris: uris.optional(),
    authMethod: z.enum(AUTH_METHODS).optional().openapi({ description: "Default client_secret_basic" }),
    scopes: z
      .array(z.string().max(200))
      .max(100)
      .nullable()
      .optional()
      .openapi({ description: "Prefixed catalog names and OpenID Connect scopes; null or absent for any" }),
    firstParty: z.boolean().optional(),
  })
  .strict();
const ServiceBody = z
  .object({
    kind: z.literal("service"),
    name,
    scopes: z
      .array(z.string().max(200))
      .min(1)
      .max(100)
      .openapi({ description: "Catalog names, prefixed or short; no OpenID Connect scope, no wildcard" }),
    authMethod: z
      .enum(["client_secret_basic", "client_secret_post"])
      .optional()
      .openapi({ description: "Default client_secret_basic" }),
    description: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls")
      .optional(),
    allowPrivileged: z
      .boolean()
      .optional()
      .openapi({ description: "Needed for system:admin, users:write, company:export and company:import" }),
  })
  .strict();
const CreateBody = z.union([InteractiveBody, ServiceBody]);

const ListQuery = listParamsSchema.extend({ kind: z.enum(OAUTH_CLIENT_KINDS).optional() });

const admin = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const ok = <T extends z.ZodTypeAny>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const common = {
  403: problemResponse("insufficient_scope naming system:admin, or a device credential (forbidden)"),
  404: problemResponse("No such client (not-found)"),
};
const KEYED = " Accepts Idempotency-Key.";
const SECRET = " The response holds a secret, shown once: Idempotency-Key is refused (400).";

const listRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/idp/clients",
    tags: ["idp"],
    operationId: "idp.clients.list",
    summary: "List the authorization server's clients, never their secrets",
    description: "In creation order, a page at a time; kind filters.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { query: ListQuery },
    responses: {
      200: ok("Clients", z.object({ items: z.array(Client), nextCursor: z.string().nullable() })),
      400: problemResponse("A bad query or cursor (validation, invalid-cursor)"),
      403: common[403],
    },
  }),
  admin,
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/idp/clients/{clientId}",
    tags: ["idp"],
    operationId: "idp.clients.get",
    summary: "Read one client",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { params: ClientId },
    responses: { 200: ok("The client", Client), ...common },
  }),
  admin,
);

const createClientRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/idp/clients",
    tags: ["idp"],
    operationId: "idp.clients.create",
    summary: "Register a client for the authorization code flow with PKCE, or a service account",
    description:
      "kind interactive (the default): confidential (client_secret_basic or client_secret_post) unless " +
      "authMethod is none; firstParty skips consent. kind service: a service account, an OAuth client " +
      "using client_credentials for exactly the scopes listed, and its principal, together; system:admin " +
      "and users:write need allowPrivileged, and the caller must hold every scope listed except a " +
      "service-account-only one (403 insufficient_scope naming the first it lacks). The operator's " +
      "instance:* scopes are refused (422 operator-scope): only the CLI gives them. A secret is returned " +
      `once and only its hash is stored.${SECRET}`,
    middleware: [requireScope(SCOPE.systemAdmin), refuseIdempotencyKey()],
    request: { body: { content: { "application/json": { schema: CreateBody } }, required: true } },
    responses: {
      201: ok(
        "Registered",
        z.object({
          client: Client,
          clientSecret: z.string().nullable(),
          principalId: z.string().optional().openapi({ description: "A service account only" }),
        }),
      ),
      400: problemResponse("A bad body, or an Idempotency-Key (validation)"),
      403: problemResponse(
        "insufficient_scope naming system:admin, or a scope a service account is to have that the caller " +
          "lacks; or a device credential (forbidden)",
      ),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse(
        "invalid-client (a redirect URI this server refuses), unknown-scope, unavailable-scope, " +
          "operator-scope or privileged-scope",
      ),
    },
  }),
  admin,
);

const statusRoute = (verb: "disable" | "enable", summary: string, description: string) =>
  classifyRoute(
    createRoute({
      method: "post",
      path: `/v1/idp/clients/{clientId}/${verb}`,
      tags: ["idp"],
      operationId: `idp.clients.${verb}`,
      summary,
      description: description + KEYED,
      middleware: [requireScope(SCOPE.systemAdmin)],
      request: { params: ClientId },
      responses: {
        200: ok(
          "The client as it is now, and what was removed",
          z.object({
            client: Client,
            changed: z.boolean(),
            dropped: z.object({ refreshTokens: z.number().int().optional(), codes: z.number().int() }),
            principal: z
              .object({ id: z.string(), status: z.enum(["active", "disabled"]) })
              .optional()
              .openapi({ description: "A service account only: its principal, changed with it" }),
          }),
        ),
        ...common,
        409: problemResponse("idempotency-in-progress, or service-principal-missing"),
        422: problemResponse("idempotency-mismatch"),
      },
    }),
    admin,
  );

const SERVICE_CHANGE =
  " A service account's principal changes with it, and the caller must hold every scope it has " +
  "(service-account-only ones excepted).";
const disableRoute = statusRoute(
  "disable",
  "Disable a client",
  "Refused at authorize and token from now on. Its refresh tokens and unspent codes are removed; access " +
    "tokens already issued run out, except a service account's, whose principal is disabled so they are " +
    `refused at once. Consents stay.${SERVICE_CHANGE}`,
);
const enableRoute = statusRoute(
  "enable",
  "Enable a client",
  "Its unspent codes are removed again, so none minted while it was being disabled is spent after; refresh " +
    `tokens are not restored. Consents stay. A service account's principal is enabled too.${SERVICE_CHANGE}`,
);

const rotateRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/idp/clients/{clientId}/rotate-secret",
    tags: ["idp"],
    operationId: "idp.clients.rotateSecret",
    summary: "Give a confidential client or a service account a new secret",
    description: `The old secret stops working at once; grants stay.${SERVICE_CHANGE}${SECRET}`,
    middleware: [requireScope(SCOPE.systemAdmin), refuseIdempotencyKey()],
    request: { params: ClientId },
    responses: {
      200: ok("The new secret", z.object({ clientId: z.string(), clientSecret: z.string() })),
      400: problemResponse("An Idempotency-Key (validation)"),
      ...common,
      409: problemResponse("A public client has no secret (public-client)"),
    },
  }),
  admin,
);

const removeRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/idp/clients/{clientId}",
    tags: ["idp"],
    operationId: "idp.clients.remove",
    summary: "Remove a client",
    description:
      "With its refresh tokens, unspent codes and consents. Access tokens it holds run out. A client " +
      "IDP_CLIENTS_FILE names comes back at the next boot. A service account's principal is disabled, " +
      `unlinked and kept, so its tokens stop working at once.${SERVICE_CHANGE}${KEYED}`,
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { params: ClientId },
    responses: {
      204: { description: "Removed" },
      ...common,
      409: problemResponse("idempotency-in-progress"),
      422: problemResponse("idempotency-mismatch"),
    },
  }),
  admin,
);

type Presented = ReturnType<typeof presentClient>;
type ServicePart = { principal: { id: string; status: string } | null; description: string | null };
const wire = (c: Presented, service?: ServicePart) => ({
  ...c,
  createdAt: c.createdAt?.toISOString() ?? null,
  lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
  ...(service
    ? {
        principalId: service.principal?.id ?? null,
        principalStatus: service.principal?.status ?? null,
        description: service.description,
      }
    : {}),
});

// Clients as the API shows them, a service account with its principal.
async function presentAll(db: Db | Tx, clients: readonly ClientRecord[]) {
  const principals = await servicePrincipalsOf(
    db,
    clients.filter((c) => c.kind === "service").map((c) => c.clientId),
  );
  return clients.map((c) =>
    wire(
      presentClient(c),
      c.kind === "service"
        ? { principal: principals.get(c.clientId) ?? null, description: c.description }
        : undefined,
    ),
  );
}

// A service account's registered scopes, as catalog names.
const scopesOf = (client: ClientRecord, prefix: string): Scope[] =>
  (client.scopes ?? []).flatMap((name) => {
    const scope = fromWire(name, prefix);
    return scope ? [scope] : [];
  });

const unknownScope = () =>
  new Problem(422, "unknown-scope", "Unprocessable Content", "A scope is not in the catalog");

// ensureResource: the authorization server's instance resolved, which seeds
// the API resource a client is linked to.
export function mountIdpClients(
  app: OpenAPIHono<PrincipalEnv>,
  deps: IdpDeps,
  ensureResource: () => Promise<unknown>,
) {
  const { config } = deps;
  const prefix = config.scopePrefix;
  const what = "OAuth clients";
  const respond = (c: Context<PrincipalEnv>, result: { status: number; body: unknown }, headers = {}) =>
    c.json(result.body as never, result.status as 200, headers) as never;

  // The client a path names. Anything that is not a client id matches none
  // and is not recorded: it may be a secret pasted in the wrong place.
  const idOf = (given: string) => (isClientId(given) ? given : null);
  // A client's kind never changes, so it is read before the change, to choose
  // the command the change is audited as. Undefined: no such client.
  const kindOf = async (clientId: string | null) =>
    clientId === null ? undefined : (await readClient(deps.db, clientId))?.kind;
  // Any client but a service account. A service account never reaches this:
  // kindOf chose the service-account route, and no client id ever changes
  // kind (a service account's id is generated, the seed file makes only
  // interactive clients and refuses another kind's id).
  const locked = async (tx: Tx, clientId: string | null, draft: AuditDraft) => {
    const client = clientId === null ? undefined : await lockClient(tx, clientId);
    if (!client) throw notFound("Client not found");
    draft.target = client.clientId;
    return client;
  };
  // A service account does not disable or delete itself.
  const notSelf = async (tx: Tx, clientId: string, current: Parameters<typeof assertNotSelf>[0]) => {
    const own = await findPrincipalBySubject(tx, BUILTIN_ISSUER, clientId);
    assertNotSelf(current, own?.kind === "service" ? own.id : null);
  };
  // A service account, locked after the owner lock, and judged: the caller
  // must cover every scope it has.
  const lockedService = async (
    tx: Tx,
    clientId: string,
    draft: AuditDraft,
    current: Parameters<typeof assertCanManageServiceAccount>[0],
  ) => {
    const client = await lockServiceAccount(tx, clientId);
    draft.target = client.clientId;
    assertCanManageServiceAccount(current, scopesOf(client, prefix), prefix);
    return client;
  };

  app.openapi(listRoute, async (c) => {
    await judgedRead(deps, adminCaller(c, what), SCOPE.systemAdmin);
    const { limit, cursor, kind } = c.req.valid("query");
    const rows = await pageClients(deps.db, {
      limit,
      ...(kind ? { kind } : {}),
      ...(cursor ? { after: decodeIdCursor(cursor).id } : {}),
    });
    const { items, nextCursor } = page(rows, limit, (row) => ({ id: row.id }));
    return respond(c, { status: 200, body: { items: await presentAll(deps.db, items), nextCursor } });
  });

  app.openapi(getRoute, async (c) => {
    await judgedRead(deps, adminCaller(c, what), SCOPE.systemAdmin);
    const clientId = idOf(c.req.valid("param").clientId);
    const client = clientId === null ? undefined : await readClient(deps.db, clientId);
    if (!client) throw notFound("Client not found");
    const [shown] = await presentAll(deps.db, [client]);
    return respond(c, { status: 200, body: shown });
  });

  app.openapi(createClientRoute, async (c) => {
    const p = adminCaller(c, what);
    const body = c.req.valid("json");
    if (body.kind === "service") {
      const scopes = body.scopes.map((value) => {
        const scopeName = value.startsWith(prefix) ? value.slice(prefix.length) : value;
        if (!isScope(scopeName)) throw unknownScope();
        return scopeName;
      });
      const unique = [...new Set(scopes)];
      const authMethod = body.authMethod ?? "client_secret_basic";
      const allowPrivileged = body.allowPrivileged ?? false;
      await ensureResource();
      const draft: AuditDraft = {
        target: null,
        detail: {
          name: body.name,
          scopes: unique.map((scope) => `${prefix}${scope}`),
          allowPrivileged,
          authMethod,
          descriptionSet: body.description !== undefined,
        },
      };
      const result = await adminChange(
        deps,
        c,
        p,
        {
          command: "idp service-account create",
          draft,
          path: c.req.path,
          idempotent: false,
          scope: SCOPE.systemAdmin,
        },
        async (tx, current) => {
          // What may be asked first (422), then whether this caller may (403).
          assertServiceScopes(unique, { allowPrivileged });
          assertCanManageServiceAccount(current, unique, prefix);
          const made = await createServiceAccount(tx, config, {
            name: body.name,
            scopes: unique,
            allowPrivileged,
            authMethod,
            description: body.description ?? null,
          });
          draft.target = made.clientId;
          Object.assign(draft.detail, { clientId: made.clientId, principalId: made.principalId });
          const client = await lockClient(tx, made.clientId);
          if (!client) throw new Error("the new client is missing");
          const [shown] = await presentAll(tx, [client]);
          return {
            status: 201,
            body: { client: shown, clientSecret: made.clientSecret, principalId: made.principalId },
          };
        },
      );
      return respond(c, result, { "cache-control": "no-store" });
    }
    const scopes =
      body.scopes === null || body.scopes === undefined
        ? null
        : body.scopes.map((value) => {
            const scope =
              value.startsWith(prefix) || !value.includes(":") ? clientScope(value, prefix) : null;
            if (!scope) throw unknownScope();
            return scope;
          });
    const spec: ClientSpec = {
      name: body.name,
      redirectUris: body.redirectUris,
      postLogoutRedirectUris: body.postLogoutRedirectUris ?? [],
      authMethod: body.authMethod ?? "client_secret_basic",
      scopes,
      firstParty: body.firstParty ?? false,
    };
    try {
      specColumns(spec);
    } catch (err) {
      if (err instanceof ClientSpecProblem) {
        throw new Problem(422, "invalid-client", "Unprocessable Content", err.message);
      }
      throw err;
    }
    await ensureResource();
    const draft: AuditDraft = {
      target: null,
      detail: {
        name: spec.name,
        authMethod: spec.authMethod,
        redirectUris: spec.redirectUris,
        postLogoutRedirectUris: spec.postLogoutRedirectUris,
        scopes,
        firstParty: spec.firstParty,
      },
    };
    const result = await adminChange(
      deps,
      c,
      p,
      { command: "idp client add", draft, path: c.req.path, idempotent: false, scope: SCOPE.systemAdmin },
      async (tx, current) => {
        if (spec.firstParty) {
          const catalog =
            spec.scopes === null
              ? null
              : spec.scopes.flatMap((name) => {
                  const scope = fromWire(name, prefix);
                  return scope ? [scope] : [];
                });
          assertCanRegisterFirstParty(current, catalog, prefix);
        }
        const made = await registerClient(tx, config.apiResource, spec);
        draft.target = made.clientId;
        draft.detail.clientId = made.clientId;
        const client = await lockClient(tx, made.clientId);
        if (!client) throw new Error("the new client is missing");
        return {
          status: 201,
          body: { client: wire(presentClient(client)), clientSecret: made.clientSecret },
        };
      },
    );
    return respond(c, result, { "cache-control": "no-store" });
  });

  for (const [route, disabled] of [
    [disableRoute, true],
    [enableRoute, false],
  ] as const) {
    app.openapi(route, async (c) => {
      const p = adminCaller(c, what);
      const clientId = idOf(c.req.valid("param").clientId);
      const verb = disabled ? "disable" : "enable";
      const draft: AuditDraft = { target: null, detail: { clientId } };
      const service = (await kindOf(clientId)) === "service" && clientId !== null;
      const spec = {
        draft,
        path: clientId === null ? c.req.path : `/v1/idp/clients/${clientId}/${verb}`,
        idempotent: true,
        scope: SCOPE.systemAdmin,
      } as const;
      if (service) {
        const result = await adminChange(
          deps,
          c,
          p,
          { ...spec, command: disabled ? "idp service-account disable" : "idp service-account enable" },
          async (tx, current) => {
            await lockedService(tx, clientId, draft, current);
            if (disabled) await notSelf(tx, clientId, current);
            const change = await setServiceAccountStatus(tx, clientId, disabled);
            Object.assign(draft.detail, {
              name: change.client.name,
              principalId: change.principalAfter.id,
              changed: change.changed,
              principalBefore: change.principalBefore.status,
            });
            const [shown] = await presentAll(tx, [change.client]);
            return {
              status: 200,
              body: {
                client: shown,
                changed: change.changed,
                dropped: {
                  ...(disabled ? { refreshTokens: change.dropped.refreshTokens } : {}),
                  codes: change.dropped.codes,
                },
                principal: { id: change.principalAfter.id, status: change.principalAfter.status },
              },
            };
          },
        );
        return respond(c, result);
      }
      const result = await adminChange(
        deps,
        c,
        p,
        { ...spec, command: disabled ? "idp client disable" : "idp client enable" },
        async (tx) => {
          const client = await locked(tx, clientId, draft);
          const change = await setClientDisabled(tx, client.clientId, disabled);
          Object.assign(draft.detail, {
            changed: change.changed,
            ...(disabled ? { refreshTokens: change.refreshTokens } : {}),
            codes: change.codes,
          });
          const after = await lockClient(tx, client.clientId);
          if (!after) throw new Error("the client is missing");
          return {
            status: 200,
            body: {
              client: wire(presentClient(after)),
              changed: change.changed,
              dropped: { ...(disabled ? { refreshTokens: change.refreshTokens } : {}), codes: change.codes },
            },
          };
        },
      );
      return respond(c, result);
    });
  }

  app.openapi(rotateRoute, async (c) => {
    const p = adminCaller(c, what);
    const clientId = idOf(c.req.valid("param").clientId);
    const draft: AuditDraft = { target: null, detail: { clientId } };
    const spec = { draft, path: c.req.path, idempotent: false, scope: SCOPE.systemAdmin } as const;
    if ((await kindOf(clientId)) === "service" && clientId !== null) {
      const result = await adminChange(
        deps,
        c,
        p,
        { ...spec, command: "idp service-account rotate-secret" },
        async (tx, current) => {
          await lockedService(tx, clientId, draft, current);
          const rotated = await rotateServiceAccountSecret(tx, clientId);
          return { status: 200, body: { clientId, clientSecret: rotated.clientSecret } };
        },
      );
      return respond(c, result, { "cache-control": "no-store" });
    }
    const result = await adminChange(
      deps,
      c,
      p,
      { ...spec, command: "idp client rotate-secret" },
      async (tx) => {
        const client = await locked(tx, clientId, draft);
        if (client.authMethod === "none") throw refused("public-client", "A public client has no secret");
        const secret = await rotateClientSecret(tx, client.clientId);
        return { status: 200, body: { clientId: client.clientId, clientSecret: secret } };
      },
    );
    return respond(c, result, { "cache-control": "no-store" });
  });

  app.openapi(removeRoute, async (c) => {
    const p = adminCaller(c, what);
    const clientId = idOf(c.req.valid("param").clientId);
    const draft: AuditDraft = { target: null, detail: { clientId } };
    const spec = {
      draft,
      path: clientId === null ? c.req.path : `/v1/idp/clients/${clientId}`,
      idempotent: true,
      scope: SCOPE.systemAdmin,
    } as const;
    if ((await kindOf(clientId)) === "service" && clientId !== null) {
      await adminChange(
        deps,
        c,
        p,
        { ...spec, command: "idp service-account delete" },
        async (tx, current) => {
          await lockedService(tx, clientId, draft, current);
          await notSelf(tx, clientId, current);
          const deleted = await deleteServiceAccount(tx, clientId);
          Object.assign(draft.detail, {
            name: deleted.client.name,
            principalId: deleted.principalId,
            scopes: deleted.client.scopes,
          });
          return { status: 204, body: {} };
        },
      );
      return c.body(null, 204) as never;
    }
    await adminChange(deps, c, p, { ...spec, command: "idp client remove" }, async (tx) => {
      const client = await locked(tx, clientId, draft);
      const removed = await removeClient(tx, client.clientId);
      Object.assign(draft.detail, { name: client.name, ...removed });
      return { status: 204, body: {} };
    });
    return c.body(null, 204) as never;
  });
}
