import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { buildApp, FORWARDED_AUTH_ROUTES } from "../../src/app.js";
import { ALL_SCOPES, isScope, SCOPE, SCOPE_CATALOG, type Scope } from "../../src/core/auth/scopes.js";
import {
  AUTH_DISPATCHER_PATH,
  declareRoute,
  type RouteAuth,
  routeAuthOf,
} from "../../src/policy/credentials.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";

const PROBE = "POST /v1/probes/:id/probe";

const PUBLIC = [
  "GET /llms.txt",
  "GET /openapi.json",
  "GET /v1/auth/error",
  "GET /v1/auth/get-session",
  "GET /v1/auth/ok",
  "GET /v1/auth/passkey/generate-authenticate-options",
  "GET /v1/system/health",
  "GET /v1/system/version",
  "POST /v1/auth/passkey/verify-authentication",
  "POST /v1/auth/sign-in",
  "POST /v1/auth/sign-in/email",
  "POST /v1/auth/sign-in/username",
  "POST /v1/auth/sign-out",
  "POST /v1/auth/unlock",
];

const AUTHENTICATED = [
  "GET /v1/auth/passkey/generate-register-options",
  "GET /v1/auth/passkey/list-user-passkeys",
  "GET /v1/me",
  "GET /v1/system/actions",
  "POST /v1/auth/device-sessions",
  "POST /v1/auth/passkey/delete-passkey",
  "POST /v1/auth/passkey/update-passkey",
  "POST /v1/auth/passkey/verify-registration",
];

const own = (scope: Scope): RouteAuth => ({ kind: "scoped", scopes: [scope], orOwnSession: true });

const SCOPED: Record<string, RouteAuth> = {
  "GET /v1/events": { kind: "scoped", scopes: [SCOPE.eventsRead] },
  "GET /v1/events/stream": { kind: "scoped", scopes: [SCOPE.eventsRead] },
  "DELETE /v1/users/:id/api-keys/:keyId": own(SCOPE.usersWrite),
  "DELETE /v1/users/:id/credentials/:credId": own(SCOPE.usersWrite),
  "GET /v1/users/:id/api-keys": own(SCOPE.usersRead),
  "GET /v1/users/:id/credentials": own(SCOPE.usersRead),
  "POST /v1/users/:id/api-keys": own(SCOPE.usersWrite),
  [PROBE]: { kind: "scoped", scopes: [SCOPE.maintenanceDelete] },
};

let routes: Map<string, RouteAuth | undefined>;

beforeAll(() => {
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
  const app = buildApp({
    db: null as never,
    auth: { handler: () => new Response() } as never,
    config: {} as never,
    version: "test",
    eventBus: { subscribe: () => () => {} } as never,
    issueSession: async () => "",
    driverProfileIdFor: async () => null,
  });
  // The auth dispatcher is not itself a route: its forwarded sub-paths are.
  const mounted = [
    ...app.routes.filter((r) => r.method !== "ALL" && r.path !== AUTH_DISPATCHER_PATH),
    ...FORWARDED_AUTH_ROUTES.map((r) => ({ method: r.method, path: `/v1/auth/${r.sub}` })),
  ];
  routes = new Map(mounted.map((r) => [`${r.method} ${r.path}`, routeAuthOf(r.method, r.path)]));
});

const ofKind = (kind: RouteAuth["kind"]) =>
  [...routes]
    .filter(([, auth]) => auth?.kind === kind)
    .map(([key]) => key)
    .sort();

const usedScopes = () =>
  new Set(
    [...routes]
      .filter(([key]) => key !== PROBE)
      .flatMap(([, auth]) => (auth?.kind === "scoped" ? [...auth.scopes] : [])),
  );

describe("route walk", () => {
  it("declares an auth requirement for every mounted and forwarded route", () => {
    expect([...routes].filter(([, auth]) => !auth).map(([key]) => key)).toEqual([]);
  });

  it("allows anonymous callers on the listed routes only", () => {
    expect(ofKind("public")).toEqual([...PUBLIC].sort());
  });

  it("requires sign-in but no scope on the listed routes only", () => {
    expect(ofKind("authenticated")).toEqual([...AUTHENTICATED].sort());
  });

  it("declares the scopes of every scoped route, actions included", () => {
    expect(Object.fromEntries(ofKind("scoped").map((key) => [key, routes.get(key)]))).toEqual(SCOPED);
    for (const auth of routes.values()) {
      if (auth?.kind !== "scoped") continue;
      expect(auth.scopes.length).toBeGreaterThan(0);
      expect(auth.scopes.filter((s) => !isScope(s))).toEqual([]);
    }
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
