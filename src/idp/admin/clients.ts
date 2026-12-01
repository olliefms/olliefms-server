import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { UNSAFE_NAME } from "../../cli/args.js";
import type { AuditDraft } from "../../cli/audit.js";
import { refused } from "../../cli/errors.js";
import { classifyRoute, type PrincipalEnv, requireScope, SCOPE } from "../../core/auth/public.js";
import type { Tx } from "../../db/client.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { notFound, Problem } from "../../http/problems.js";
import {
  AUTH_METHODS,
  type ClientSpec,
  ClientSpecProblem,
  listClients,
  lockClient,
  presentClient,
  registerClient,
  removeClient,
  rotateClientSecret,
  setClientDisabled,
  specColumns,
} from "../clients.js";
import { CLIENT_ID_RE, clientScope } from "../clientsFile.js";
import type { IdpDeps } from "../deps.js";
import { adminCaller, adminChange, judgedRead, problemResponse, refuseIdempotencyKey } from "./common.js";

// The authorization server's clients over HTTP, built-in mode only, as the
// `olliefms idp client` commands manage them: every route needs system:admin,
// reads included (a client's registration is the instance's configuration).
// A client registered here uses the authorization code grant with PKCE, as
// every client does (src/idp/clients.ts); there is no update: remove and add.
// IDP_CLIENTS_FILE wins at the next boot for a client it names, except the
// disabled flag. A secret is shown once, so the routes that answer one refuse
// Idempotency-Key and answer no-store. Each change is audited as the CLI's
// command, with os_user "(api)" and the caller's principal; none writes an event.

const Client = z
  .object({
    clientId: z.string(),
    kind: z.enum(["interactive", "service", "dynamic"]).openapi({
      description:
        "interactive: registered by an admin for the code flow; service: a service account " +
        "(client_credentials); dynamic: a public client that registered itself (IDP_DCR)",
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
  })
  .openapi("IdpClient");

const ClientId = z.object({ clientId: z.string() });

const uris = z.array(z.string().max(2000)).max(20);
const CreateBody = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls"),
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
  "open",
  createRoute({
    method: "get",
    path: "/v1/idp/clients",
    tags: ["idp"],
    operationId: "idp.clients.list",
    summary: "List the authorization server's clients, never their secrets",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: { 200: ok("Clients", z.object({ items: z.array(Client) })), 403: common[403] },
  }),
  admin,
);

const getRoute = classifyRoute(
  "open",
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
  "open",
  createRoute({
    method: "post",
    path: "/v1/idp/clients",
    tags: ["idp"],
    operationId: "idp.clients.create",
    summary: "Register a client for the authorization code flow with PKCE",
    description:
      "Confidential (client_secret_basic or client_secret_post) unless authMethod is none. A confidential " +
      `client's secret is returned once and only its hash is stored. firstParty skips consent.${SECRET}`,
    middleware: [requireScope(SCOPE.systemAdmin), refuseIdempotencyKey()],
    request: { body: { content: { "application/json": { schema: CreateBody } }, required: true } },
    responses: {
      201: ok("Registered", z.object({ client: Client, clientSecret: z.string().nullable() })),
      400: problemResponse("A bad body, or an Idempotency-Key (validation)"),
      403: common[403],
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse("invalid-client (a redirect URI this server refuses) or unknown-scope"),
    },
  }),
  admin,
);

const statusRoute = (verb: "disable" | "enable", summary: string, description: string) =>
  classifyRoute(
    "open",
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
          }),
        ),
        ...common,
        409: problemResponse("idempotency-in-progress"),
        422: problemResponse("idempotency-mismatch"),
      },
    }),
    admin,
  );

const disableRoute = statusRoute(
  "disable",
  "Disable a client",
  "Refused at authorize and token from now on. Its refresh tokens and unspent codes are removed; access " +
    "tokens already issued run out. Consents stay.",
);
const enableRoute = statusRoute(
  "enable",
  "Enable a client",
  "Its unspent codes are removed again, so none minted while it was being disabled is spent after; refresh " +
    "tokens are not restored. Consents stay.",
);

const rotateRoute = classifyRoute(
  "open",
  createRoute({
    method: "post",
    path: "/v1/idp/clients/{clientId}/rotate-secret",
    tags: ["idp"],
    operationId: "idp.clients.rotateSecret",
    summary: "Give a confidential client a new secret",
    description: `The old secret stops working at once; grants stay.${SECRET}`,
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
  "open",
  createRoute({
    method: "delete",
    path: "/v1/idp/clients/{clientId}",
    tags: ["idp"],
    operationId: "idp.clients.remove",
    summary: "Remove a client",
    description:
      "With its refresh tokens, unspent codes and consents. Access tokens it holds run out. A client " +
      `IDP_CLIENTS_FILE names comes back at the next boot.${KEYED}`,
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
const wire = (c: Presented) => ({
  ...c,
  createdAt: c.createdAt?.toISOString() ?? null,
  lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
});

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
  const idOf = (given: string) => (CLIENT_ID_RE.test(given) ? given : null);
  const locked = async (tx: Tx, clientId: string | null, draft: AuditDraft) => {
    const client = clientId === null ? undefined : await lockClient(tx, clientId);
    if (!client) throw notFound("Client not found");
    draft.target = client.clientId;
    if (client.kind === "service") {
      throw refused("service-account", "This client is a service account, changed only with its principal");
    }
    return client;
  };

  app.openapi(listRoute, async (c) => {
    await judgedRead(deps, adminCaller(c, what), SCOPE.systemAdmin);
    const items = (await listClients(deps.db)).map((client) => wire(presentClient(client)));
    return respond(c, { status: 200, body: { items } });
  });

  app.openapi(getRoute, async (c) => {
    await judgedRead(deps, adminCaller(c, what), SCOPE.systemAdmin);
    const clientId = idOf(c.req.valid("param").clientId);
    const client =
      clientId === null ? undefined : (await listClients(deps.db)).find((x) => x.clientId === clientId);
    if (!client) throw notFound("Client not found");
    return respond(c, { status: 200, body: wire(presentClient(client)) });
  });

  app.openapi(createClientRoute, async (c) => {
    const p = adminCaller(c, what);
    const body = c.req.valid("json");
    const scopes =
      body.scopes === null || body.scopes === undefined
        ? null
        : body.scopes.map((value) => {
            const scope =
              value.startsWith(prefix) || !value.includes(":") ? clientScope(value, prefix) : null;
            if (!scope) {
              throw new Problem(
                422,
                "unknown-scope",
                "Unprocessable Content",
                "A scope is not in the catalog",
              );
            }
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
      async (tx) => {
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
      const result = await adminChange(
        deps,
        c,
        p,
        {
          command: disabled ? "idp client disable" : "idp client enable",
          draft,
          path: clientId === null ? c.req.path : `/v1/idp/clients/${clientId}/${verb}`,
          idempotent: true,
          scope: SCOPE.systemAdmin,
        },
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
    const result = await adminChange(
      deps,
      c,
      p,
      {
        command: "idp client rotate-secret",
        draft,
        path: c.req.path,
        idempotent: false,
        scope: SCOPE.systemAdmin,
      },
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
    await adminChange(
      deps,
      c,
      p,
      {
        command: "idp client remove",
        draft,
        path: clientId === null ? c.req.path : `/v1/idp/clients/${clientId}`,
        idempotent: true,
        scope: SCOPE.systemAdmin,
      },
      async (tx) => {
        const client = await locked(tx, clientId, draft);
        const removed = await removeClient(tx, client.clientId);
        Object.assign(draft.detail, { name: client.name, ...removed });
        return { status: 204, body: {} };
      },
    );
    return c.body(null, 204) as never;
  });
}
