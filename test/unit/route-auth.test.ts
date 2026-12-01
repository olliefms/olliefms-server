import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { DEFAULT_SCOPE_PREFIX, fromWire, toWire } from "../../src/core/auth/prefix.js";
import { ALL_SCOPES, SCOPE, SCOPE_CATALOG, type Scope } from "../../src/core/auth/scopes.js";
import { AUTHORIZATION_SERVER_ROUTES } from "../../src/idp/oauthRoutes.js";
import { FORWARDED_AUTH_ROUTES } from "../../src/idp/routes.js";
import {
  AUTH_DISPATCHER_PATH,
  declareRoute,
  honoPath,
  type RouteAuth,
  routeAuthOf,
} from "../../src/policy/credentials.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { stubApp } from "../helpers/stubApp.js";

const PROBE = "POST /v1/probes/{id}/probe";

// Operations in the document.
const PUBLIC_OPERATIONS = [
  "GET /v1/system/health",
  "GET /v1/system/version",
  "POST /v1/auth/sign-in",
  "POST /v1/devices/{id}/unlock",
];

const AUTHENTICATED_OPERATIONS = ["GET /v1/me", "GET /v1/system/actions"];

type Published = { scopes: string[]; ownSession?: true };
const wire = (scope: Scope) => toWire(scope, DEFAULT_SCOPE_PREFIX);
const any = (scope: Scope): Published => ({ scopes: [wire(scope)] });
const orOwn = (scope: Scope): Published => ({ scopes: [wire(scope)], ownSession: true });

const SCOPED_OPERATIONS: Record<string, Published> = {
  "GET /v1/events": any(SCOPE.eventsRead),
  "GET /v1/events/stream": any(SCOPE.eventsRead),
  "GET /v1/principals": any(SCOPE.usersRead),
  "GET /v1/principals/{id}": any(SCOPE.usersRead),
  "POST /v1/principals/{id}/disable": any(SCOPE.usersWrite),
  "POST /v1/principals/{id}/enable": any(SCOPE.usersWrite),
  "DELETE /v1/users/{id}/credentials/{credId}": orOwn(SCOPE.usersWrite),
  "GET /v1/users/{id}/credentials": orOwn(SCOPE.usersRead),
  "GET /v1/idp/clients": any(SCOPE.systemAdmin),
  "GET /v1/idp/clients/{clientId}": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients/{clientId}/disable": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients/{clientId}/enable": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients/{clientId}/rotate-secret": any(SCOPE.systemAdmin),
  "DELETE /v1/idp/clients/{clientId}": any(SCOPE.systemAdmin),
  "GET /v1/idp/users": any(SCOPE.usersRead),
  "GET /v1/idp/users/{id}": any(SCOPE.usersRead),
  "POST /v1/idp/users": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/disable": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/enable": any(SCOPE.usersWrite),
  "PUT /v1/idp/users/{id}/roles": any(SCOPE.usersWrite),
  "PUT /v1/idp/users/{id}/scopes": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/password": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/links": any(SCOPE.usersWrite),
  "GET /v1/devices": any(SCOPE.devicesRead),
  "GET /v1/devices/{id}": any(SCOPE.devicesRead),
  "POST /v1/devices": any(SCOPE.devicesWrite),
  "POST /v1/devices/{id}/rotate-secret": any(SCOPE.devicesWrite),
  "POST /v1/devices/{id}/revoke": any(SCOPE.devicesWrite),
  [PROBE]: any(SCOPE.maintenanceDelete),
};

// Mounted or forwarded routes the document does not describe.
const PUBLIC_UNDOCUMENTED = [
  // The authorization server's routes: OAuth endpoints, documents and pages.
  ...AUTHORIZATION_SERVER_ROUTES.map((r) => `${r.method} ${r.path}`),
  "GET /.well-known/oauth-protected-resource",
  "GET /llms.txt",
  "GET /openapi.json",
  "GET /v1/auth/error",
  "GET /v1/auth/get-session",
  "GET /v1/auth/ok",
  "GET /v1/auth/passkey/generate-authenticate-options",
  "POST /v1/auth/passkey/verify-authentication",
  "POST /v1/auth/sign-in/email",
  "POST /v1/auth/sign-in/username",
  "POST /v1/auth/sign-out",
];

const AUTHENTICATED_UNDOCUMENTED = [
  "GET /v1/auth/passkey/generate-register-options",
  "GET /v1/auth/passkey/list-user-passkeys",
  "POST /v1/auth/passkey/delete-passkey",
  "POST /v1/auth/passkey/update-passkey",
  "POST /v1/auth/passkey/verify-registration",
];

const own = (scope: Scope): RouteAuth => ({ kind: "scoped", scopes: [scope], orOwnSession: true });

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

type Operation = { "x-required-scopes"?: string[]; "x-own-session-without-scope"?: boolean };

let routes: Map<string, RouteAuth | undefined>;
let operations: Map<string, Operation>;

beforeAll(async () => {
  resetRegistry();
  registerAction({
    resource: "probes",
    name: "probe",
    scope: SCOPE.maintenanceDelete,
    summary: "Covers action routes",
    input: z.object({}),
    output: z.object({}),
    mcp: { name: "probe", description: "probe" },
    policy: {
      listFilter: () => null,
      canRead: () => true,
      fieldMask: () => fields<{ id: string }>()("id"),
      canAct: () => ALLOW,
    },
    load: async () => internal({ id: "probe" }),
    handler: async (_ctx, row) => row,
  });
  const app = stubApp();
  // The auth dispatcher is not itself a route: its forwarded sub-paths are.
  const mounted = [
    ...app.routes.filter((r) => r.method !== "ALL" && r.path !== AUTH_DISPATCHER_PATH),
    ...FORWARDED_AUTH_ROUTES.map((r) => ({ method: r.method, path: `/v1/auth/${r.sub}` })),
  ];
  routes = new Map(mounted.map((r) => [`${r.method} ${r.path}`, routeAuthOf(r.method, r.path)]));
  const doc = (await (await app.request("/openapi.json")).json()) as {
    paths: Record<string, Record<string, Operation>>;
  };
  operations = new Map(
    Object.entries(doc.paths).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([method]) => METHODS.has(method))
        .map(([method, operation]) => [`${method.toUpperCase()} ${path}`, operation] as const),
    ),
  );
});

const operationsWhere = (match: (scopes: string[] | undefined) => boolean) =>
  [...operations]
    .filter(([, operation]) => match(operation["x-required-scopes"]))
    .map(([key]) => key)
    .sort();

const scopedKeys = () => operationsWhere((scopes) => scopes !== undefined && scopes.length > 0);

describe("document walk", () => {
  it("omits x-required-scopes on the public operations only", () => {
    expect(operationsWhere((scopes) => scopes === undefined)).toEqual([...PUBLIC_OPERATIONS].sort());
  });

  it("lists no scope on the sign-in only operations", () => {
    expect(operationsWhere((scopes) => scopes?.length === 0)).toEqual([...AUTHENTICATED_OPERATIONS].sort());
  });

  it("names catalog scopes in wire form, each once", () => {
    for (const [key, operation] of operations) {
      const listed = operation["x-required-scopes"] ?? [];
      expect(
        listed.filter((name) => fromWire(name, DEFAULT_SCOPE_PREFIX) === null),
        key,
      ).toEqual([]);
      expect(new Set(listed).size, key).toBe(listed.length);
    }
  });

  it("publishes the scopes of every scoped operation, actions included", () => {
    const published = scopedKeys().map((key) => {
      const operation = operations.get(key);
      const ownSession = operation?.["x-own-session-without-scope"];
      return [
        key,
        { scopes: operation?.["x-required-scopes"], ...(ownSession !== undefined ? { ownSession } : {}) },
      ];
    });
    expect(Object.fromEntries(published)).toEqual(SCOPED_OPERATIONS);
  });

  it("marks the own-session exemption on scoped operations only", () => {
    const marked = [...operations].filter(([, operation]) => "x-own-session-without-scope" in operation);
    expect(marked.map(([key]) => key).filter((key) => !scopedKeys().includes(key))).toEqual([]);
  });
});

const undocumented = (kind: RouteAuth["kind"]) => {
  const documented = new Set([...operations.keys()].map(honoPath));
  return [...routes]
    .filter(([key, auth]) => auth?.kind === kind && !documented.has(key))
    .map(([key]) => key)
    .sort();
};

const usedScopes = () =>
  new Set(
    [...routes]
      .filter(([key]) => key !== honoPath(PROBE))
      .flatMap(([, auth]) => (auth?.kind === "scoped" ? [...auth.scopes] : [])),
  );

describe("route walk", () => {
  it("declares an auth requirement for every mounted and forwarded route", () => {
    expect([...routes].filter(([, auth]) => !auth).map(([key]) => key)).toEqual([]);
  });

  it("documents only routes that are mounted", () => {
    expect([...operations.keys()].map(honoPath).filter((key) => !routes.has(key))).toEqual([]);
  });

  it("allows anonymous callers on the listed undocumented routes only", () => {
    expect(undocumented("public")).toEqual([...PUBLIC_UNDOCUMENTED].sort());
  });

  it("requires sign-in but no scope on the listed undocumented routes only", () => {
    expect(undocumented("authenticated")).toEqual([...AUTHENTICATED_UNDOCUMENTED].sort());
  });

  it("documents every scoped route", () => {
    expect(undocumented("scoped")).toEqual([]);
  });

  it("uses or reserves every catalog scope that is not backlog", () => {
    const used = usedScopes();
    expect(
      ALL_SCOPES.filter((s) => !SCOPE_CATALOG[s].backlog && !SCOPE_CATALOG[s].reserved && !used.has(s)),
    ).toEqual([]);
  });

  it("reserves no scope a route already uses", () => {
    expect([...usedScopes()].filter((s) => SCOPE_CATALOG[s].reserved)).toEqual([]);
  });

  it("reads a requirement by OpenAPI or hono template", () => {
    expect(routeAuthOf("get", "/v1/users/{id}/credentials")).toEqual(own(SCOPE.usersRead));
    expect(routeAuthOf("PUT", "/v1/users/:id/credentials")).toBeUndefined();
  });
});

describe("declaring a route twice", () => {
  const path = "/v1/declared-twice";
  const scoped: RouteAuth = { kind: "scoped", scopes: [SCOPE.usersRead, SCOPE.usersWrite] };

  it("accepts the same requirement and refuses a different one", () => {
    declareRoute("GET", path, "open", scoped);
    expect(() =>
      declareRoute("GET", path, "open", { kind: "scoped", scopes: [SCOPE.usersWrite, SCOPE.usersRead] }),
    ).not.toThrow();
    const different: RouteAuth[] = [
      { kind: "public" },
      { kind: "authenticated" },
      { kind: "scoped", scopes: [SCOPE.usersRead] },
      { ...scoped, orOwnSession: true },
    ];
    for (const auth of different) {
      expect(() => declareRoute("GET", path, "open", auth)).toThrow(/different auth requirement/);
    }
    expect(routeAuthOf("GET", path)).toEqual(scoped);
  });
});
