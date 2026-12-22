import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { type AppDeps, buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { setStatus } from "../../src/core/auth/directory.js";
import { isSignedIn, requireScope } from "../../src/core/auth/principal.js";
import { SCOPE, SCOPE_CATALOG } from "../../src/core/auth/scopes.js";
import { createDb } from "../../src/db/client.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW, deny } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { BACKLOG_SCOPE } from "../helpers/backlogScope.js";
import { endPool } from "../helpers/db.js";
import { LocalIssuer, signingKey } from "./localIssuer.js";

// What a client learns from the server in external mode: the protected-resource
// document, the challenge on each refusal, and the same for a browser through
// CORS.

const RESOURCE = "http://localhost:3000";
const ORIGIN = "https://app.example.com";
const SECOND_ORIGIN = "http://localhost:5173";
const METADATA_PATH = "/.well-known/oauth-protected-resource";
const METADATA = `${RESOURCE}${METADATA_PATH}`;
const TYPE = "https://olliefms.org/problems/";
const NO_CREDENTIAL = `Bearer resource_metadata="${METADATA}"`;
const insufficient = (scope: string) =>
  `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${METADATA}"`;
const badToken = (description: string) =>
  `Bearer error="invalid_token", error_description="${description}", resource_metadata="${METADATA}"`;

type App = ReturnType<typeof buildApp>;

let t: TestApp;
let local: LocalIssuer;
let app: App;
let cors: App;
let subjectId: string;

function externalApp(
  env: Record<string, string> = {},
  options: Partial<Pick<AppDeps, "db" | "sseHeartbeatMs">> = {},
): App {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: RESOURCE,
    RP_ID: "localhost",
    OIDC_ISSUER: local.issuer,
    RATE_LIMIT: "off",
    ...env,
  });
  return buildApp({
    db: t.db,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
    ...options,
  });
}

const withCors = (
  env: Record<string, string> = {},
  options: Partial<Pick<AppDeps, "db" | "sseHeartbeatMs">> = {},
) => externalApp({ CORS_ORIGINS: `${ORIGIN},${SECOND_ORIGIN}`, ...env }, options);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function token(claims: Record<string, unknown> = {}, scope = "olliefms:events:read") {
  local.now = Date.now();
  return local.sign({ claims: { sub: "ana", scope, ...claims } });
}

const noFetches = () => ({ discovery: 0, jwks: 0, userinfo: 0, redirectedUserinfo: 0 });

beforeAll(async () => {
  resetRegistry();
  registerAction({
    resource: "notes",
    name: "touch",
    scope: SCOPE.maintenanceDelete,
    summary: "Touch a note",
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name: "touch_note", description: "Touch a note." },
    policy: {
      listFilter: () => null,
      canRead: (p) => isSignedIn(p),
      fieldMask: () => fields<{ id: string }>()("id"),
      canAct: (_p, _action, row) => (row?.id === "locked" ? deny("the note is locked") : ALLOW),
    },
    load: async (_ctx, id) => internal({ id }),
    handler: async (_ctx, row) => row,
  });
  t = await testApp();
  local = await LocalIssuer.start(RESOURCE);
  app = externalApp();
  cors = withCors();
  const [row] = await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer: local.issuer, subject: "ana", status: "active", displayName: "Ana" })
    .returning({ id: principalTable.id });
  if (!row) throw new Error("no principal");
  subjectId = row.id;
});

afterAll(async () => {
  await local?.stop();
  await t?.stop();
});

describe("the protected-resource metadata", () => {
  it("names the resource, the one issuer and the scopes", async () => {
    const res = await app.request(METADATA_PATH);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      resource: RESOURCE,
      authorization_servers: [local.issuer],
      scopes_supported: expect.any(Array),
      bearer_methods_supported: ["header"],
    });
  });

  it.each(["olliefms:", "fleet.test:", ""])(
    "lists the version route's scope names without backlog, prefix %j",
    async (prefix) => {
      const own = externalApp({ OIDC_SCOPE_PREFIX: prefix });
      const version = (await (await own.request("/v1/system/version")).json()) as {
        scopes: Array<{ name: string; status: string }>;
      };
      const metadata = (await (await own.request(METADATA_PATH)).json()) as { scopes_supported: string[] };
      // Nor the server operator's (src/system/scopeList.ts).
      const expected = version.scopes
        .filter((s) => s.status !== "backlog" && !s.name.startsWith(`${prefix}instance:`))
        .map((s) => s.name);
      expect(metadata.scopes_supported).toEqual(expected);
      expect(metadata.scopes_supported).toContain(`${prefix}events:read`);
      expect(metadata.scopes_supported).toContain(`${prefix}trips:read:self`);
      for (const [scope, def] of Object.entries(SCOPE_CATALOG)) {
        if (def.backlog || def.retired) expect(metadata.scopes_supported).not.toContain(`${prefix}${scope}`);
      }
      expect(version.scopes.filter((s) => s.status === "backlog").map((s) => s.name)).toEqual([
        `${prefix}${BACKLOG_SCOPE}`,
      ]);
    },
  );

  it("publishes API_RESOURCE and the issuer exactly, and builds the challenge from it", async () => {
    const resource = "https://api.example.com";
    const own = externalApp({ API_RESOURCE: resource });
    const res = await own.request(`http://attacker.example${METADATA_PATH}`, {
      headers: { host: "attacker.example", "x-forwarded-host": "attacker.example" },
    });
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ resource, authorization_servers: [local.issuer] });
    expect(text).not.toContain("attacker");
    const refused = await own.request("http://attacker.example/v1/me", {
      headers: { host: "attacker.example", "x-forwarded-host": "attacker.example" },
    });
    expect(refused.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${resource}${METADATA_PATH}"`,
    );
  });

  it("is undocumented, answers HEAD, and has no path-suffixed form", async () => {
    expect((await app.request(METADATA_PATH, { method: "HEAD" })).status).toBe(200);
    expect((await app.request(`${METADATA_PATH}/v1`)).status).toBe(404);
    const doc = (await (await app.request("/openapi.json")).json()) as { paths: Record<string, unknown> };
    expect(doc.paths).not.toHaveProperty([METADATA_PATH]);
  });
});

describe("no credential on a protected route", () => {
  it.each([
    ["GET", "/v1/me"],
    ["GET", "/v1/system/actions"],
    ["GET", "/v1/events"],
    ["GET", "/v1/events/stream"],
    ["POST", "/v1/notes/n/touch"],
    ["GET", "/v1/no-such-route"],
  ])("%s %s is 401 unauthenticated with the metadata URL and no error", async (method, path) => {
    for (const headers of [{}, { cookie: "better-auth.session_token=x" }]) {
      const res = await app.request(path, { method, headers });
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(res.headers.get("www-authenticate")).toBe(NO_CREDENTIAL);
      expect(await res.json()).toMatchObject({ type: `${TYPE}unauthenticated`, status: 401 });
    }
  });
});

describe("a bad token", () => {
  const cases: Array<[string, () => Promise<string>, string]> = [
    [
      "expired",
      async () => {
        local.now = Date.now() - 3600_000;
        return local.sign({ claims: { sub: "ana" } });
      },
      "token expired",
    ],
    [
      "tampered",
      async () => {
        const [head, , signature] = (await token()).split(".");
        const body = (await token({ sub: "mallory" })).split(".")[1];
        return `${head}.${body}.${signature}`;
      },
      "invalid signature",
    ],
    ["for another audience", () => token({ aud: ["https://other.example.com"] }), "wrong audience"],
    ["from another issuer", () => token({ iss: "https://other.example.com" }), "wrong issuer"],
    [
      "an ID token",
      async () => {
        local.now = Date.now();
        return local.sign({ claims: { sub: "ana" }, omit: ["client_id", "scope"] });
      },
      "missing client",
    ],
    [
      "signed by an unpublished key",
      async () => {
        local.now = Date.now();
        return local.sign({ claims: { sub: "ana" }, key: await signingKey("RS256", "nobody") });
      },
      "unknown signing key",
    ],
    ["not a token", async () => "opaque-value", "malformed token"],
  ];

  it.each(cases)("%s is 401 invalid_token on every guard", async (_name, make, description) => {
    const value = await make();
    for (const [method, path] of [
      ["GET", "/v1/me"],
      ["GET", "/v1/events/stream"],
      ["POST", "/v1/notes/n/touch"],
    ] as const) {
      const res = await app.request(path, { method, headers: bearer(value) });
      expect(res.status, path).toBe(401);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(res.headers.get("www-authenticate")).toBe(badToken(description));
      const text = await res.text();
      expect(JSON.parse(text)).toMatchObject({ type: `${TYPE}invalid_token`, detail: description });
      for (const part of value.split(".")) {
        if (part.length < 8) continue;
        expect(text).not.toContain(part);
        expect([...res.headers].join()).not.toContain(part);
      }
    }
  });
});

describe("a missing scope", () => {
  const cases = [
    ["GET", "/v1/events", "events:read"],
    ["GET", "/v1/events/stream", "events:read"],
    ["HEAD", "/v1/events/stream", "events:read"],
    ["POST", "/v1/notes/n/touch", "maintenance:delete"],
  ] as const;

  it.each(["olliefms:", "fleet.test:", ""])("is 403 insufficient_scope, prefix %j", async (prefix) => {
    const own = externalApp({ OIDC_SCOPE_PREFIX: prefix });
    const value = await token({}, `${prefix}trips:read`);
    for (const [method, path, scope] of cases) {
      const res = await own.request(path, { method, headers: bearer(value) });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(res.headers.get("www-authenticate")).toBe(insufficient(`${prefix}${scope}`));
      if (method === "HEAD") continue;
      expect(await res.json()).toEqual({
        type: `${TYPE}insufficient_scope`,
        title: "Forbidden",
        status: 403,
        detail: `Requires scope ${prefix}${scope}`,
        requiredScope: `${prefix}${scope}`,
      });
    }
  });

  it("is what a token with no catalog scope gets, and /v1/me still answers it", async () => {
    const value = await token({}, "openid trips:read");
    const res = await app.request("/v1/events", { headers: bearer(value) });
    expect(res.headers.get("www-authenticate")).toBe(insufficient("olliefms:events:read"));
    const me = await app.request("/v1/me", { headers: bearer(value) });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ scopes: [], scopePrefix: "olliefms:" });
  });

  it("names the plain scope and lists the one the route also accepts", async () => {
    const own = externalApp();
    own.get("/v1/probe", requireScope(SCOPE.tripsRead, SCOPE.tripsReadSelf), (c) => c.json({ ok: true }));
    const without = await own.request("/v1/probe", { headers: bearer(await token()) });
    expect(without.status).toBe(403);
    expect(without.headers.get("www-authenticate")).toBe(insufficient("olliefms:trips:read"));
    expect(await without.json()).toMatchObject({
      requiredScope: "olliefms:trips:read",
      alsoAccepted: ["olliefms:trips:read:self"],
    });
    for (const scope of ["olliefms:trips:read", "olliefms:trips:read:self"]) {
      const res = await own.request("/v1/probe", { headers: bearer(await token({}, scope)) });
      expect(res.status, scope).toBe(200);
    }
  });

  it("never infers an accepted scope from a name", async () => {
    const own = externalApp();
    own.get("/v1/probe", requireScope(SCOPE.tripsRead), (c) => c.json({ ok: true }));
    const res = await own.request("/v1/probe", {
      headers: bearer(await token({}, "olliefms:trips:read:self")),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).not.toHaveProperty("alsoAccepted");
  });

  it("is not how a policy refusal for another reason answers", async () => {
    const res = await app.request("/v1/notes/locked/touch", {
      method: "POST",
      headers: {
        ...bearer(await token({}, "olliefms:maintenance:delete")),
        "content-type": "application/json",
      },
      body: "{}",
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(await res.json()).toMatchObject({ type: `${TYPE}forbidden`, detail: "the note is locked" });
  });
});

describe("refusals with no challenge", () => {
  it("are an unknown subject and a disabled principal", async () => {
    const unknown = await app.request("/v1/me", { headers: bearer(await token({ sub: "nobody" })) });
    expect(unknown.status).toBe(403);
    expect(unknown.headers.get("www-authenticate")).toBeNull();
    await setStatus(t.db, subjectId, "disabled");
    try {
      const res = await app.request("/v1/me", { headers: bearer(await token()) });
      expect(res.status).toBe(403);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.json()).toMatchObject({ type: `${TYPE}principal_disabled` });
    } finally {
      await setStatus(t.db, subjectId, "active");
    }
  });

  it("is an issuer outage, which says when to retry", async () => {
    const cold = externalApp();
    local.jwksDown(true);
    try {
      const res = await cold.request("/v1/me", { headers: bearer(await token()) });
      expect(res.status).toBe(503);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    } finally {
      local.jwksDown(false);
    }
  });
});

describe("a public route", () => {
  it("ignores any credential: no refusal, no key fetch, no userinfo, no principal", async () => {
    // A cold verifier: judging any of these tokens would have to fetch.
    const own = externalApp({ OIDC_PROVISIONING: "create" });
    const stranger = await token({ sub: "stranger", email: "s@example.com", email_verified: true });
    local.now = Date.now() - 3600_000;
    const expired = await local.sign({ claims: { sub: "stranger" } });
    const before = (await t.db.select({ id: principalTable.id }).from(principalTable)).length;
    local.fetches = noFetches();
    for (const authorization of [`Bearer ${stranger}`, `Bearer ${expired}`, "Bearer a.b.c", "Basic dTpw"]) {
      for (const method of ["GET", "HEAD"]) {
        for (const path of [
          "/v1/system/version",
          "/v1/system/health",
          "/openapi.json",
          "/llms.txt",
          METADATA_PATH,
        ]) {
          const res = await own.request(path, { method, headers: { authorization } });
          expect(res.status, `${method} ${path}`).toBe(200);
          expect(res.headers.get("www-authenticate")).toBeNull();
        }
      }
      // A public route of the built-in mode only, so not mounted here.
      const signIn = await own.request("/v1/auth/sign-in", { method: "POST", headers: { authorization } });
      expect(signIn.status).toBe(404);
    }
    expect(local.fetches).toEqual(noFetches());
    expect((await t.db.select({ id: principalTable.id }).from(principalTable)).length).toBe(before);
    // The same token on a protected route is judged.
    const res = await own.request("/v1/events", { headers: bearer(stranger) });
    expect(res.status).toBe(200);
    expect(local.fetches.jwks).toBe(1);
  });

  it("does not make another method on its path public", async () => {
    const res = await app.request("/v1/system/version", { method: "POST", headers: bearer("a.b.c") });
    expect(res.status).toBe(401);
  });
});

describe("capabilities", () => {
  it("add auth.oidc and nothing built in", async () => {
    const body = (await (await app.request("/v1/system/version")).json()) as { capabilities: string[] };
    expect(body.capabilities).toEqual([
      "auth.device-credentials",
      "auth.oidc",
      "events.stream",
      "notes.touch",
    ]);
  });
});

describe("CORS", () => {
  const preflight = (target: App, path: string, origin: string, method = "POST") =>
    target.request(path, {
      method: "OPTIONS",
      headers: {
        origin,
        "access-control-request-method": method,
        "access-control-request-headers": "authorization,content-type,x-not-allowed",
      },
    });

  const allowed = (res: Response, origin = ORIGIN) => {
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
    expect(res.headers.get("vary")).toMatch(/\bOrigin\b/);
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "WWW-Authenticate,Retry-After,Location,Content-Disposition",
    );
  };

  const corsHeaders = (res: Response) =>
    [...res.headers.keys()].filter((name) => name.startsWith("access-control-"));

  const PATHS = [
    "/v1/me",
    "/v1/events/stream",
    "/v1/notes/n/touch",
    "/v1/system/version",
    "/openapi.json",
    "/llms.txt",
    METADATA_PATH,
  ];

  it("answers a preflight from a listed origin without a token", async () => {
    local.fetches = noFetches();
    for (const path of PATHS) {
      for (const origin of [ORIGIN, SECOND_ORIGIN]) {
        const res = await preflight(withCors(), path, origin);
        expect(res.status, path).toBe(204);
        expect(res.headers.get("access-control-allow-origin")).toBe(origin);
        expect(res.headers.get("access-control-allow-methods")).toBe("GET,HEAD,POST,PUT,PATCH,DELETE");
        expect(res.headers.get("access-control-allow-headers")).toBe(
          "Authorization,Content-Type,Idempotency-Key,Last-Event-ID,MCP-Protocol-Version",
        );
        expect(res.headers.get("access-control-max-age")).toBe("600");
        expect(res.headers.get("access-control-allow-credentials")).toBeNull();
        expect(res.headers.get("vary")).toMatch(/\bOrigin\b/);
        expect(res.headers.get("www-authenticate")).toBeNull();
      }
    }
    expect(local.fetches).toEqual(noFetches());
  });

  it("answers a preflight that carries a bad token without judging it", async () => {
    const res = await cors.request("/v1/me", {
      method: "OPTIONS",
      headers: { origin: ORIGIN, "access-control-request-method": "GET", authorization: "Bearer a.b.c" },
    });
    expect(res.status).toBe(204);
  });

  it.each([
    "https://evil.example.com",
    "https://app.example.com.evil.example",
    "https://app.example.com:8443",
    "http://app.example.com",
    "https://APP.example.com",
    "https://app.example.com/",
    "null",
    "*",
  ])("gives the unlisted origin %j no CORS header, and no 403", async (origin) => {
    for (const path of PATHS) {
      const res = await preflight(cors, path, origin);
      expect(res.status, path).toBe(204);
      expect(corsHeaders(res)).toEqual([]);
      expect(res.headers.get("vary")).toMatch(/\bOrigin\b/);
    }
    const res = await cors.request("/v1/me", { headers: { origin, ...bearer(await token()) } });
    expect(res.status).toBe(200);
    expect(corsHeaders(res)).toEqual([]);
    expect(res.headers.get("vary")).toMatch(/\bOrigin\b/);
    const refused = await cors.request("/v1/me", { headers: { origin } });
    expect(refused.status).toBe(401);
    expect(corsHeaders(refused)).toEqual([]);
  });

  it("varies on Origin when there is none, so a cache keeps the answers apart", async () => {
    const res = await cors.request(METADATA_PATH);
    expect(res.status).toBe(200);
    expect(corsHeaders(res)).toEqual([]);
    expect(res.headers.get("vary")).toMatch(/\bOrigin\b/);
  });

  it("does not take an OPTIONS from elsewhere for a preflight unless it is one", async () => {
    // No Origin, or an unlisted origin with no requested method: an ordinary request.
    for (const headers of [
      {},
      { origin: "https://evil.example.com" },
      { "access-control-request-method": "GET" },
    ]) {
      const res = await cors.request("/v1/me", { method: "OPTIONS", headers });
      expect(res.status).toBe(401);
      expect(corsHeaders(res)).toEqual([]);
    }
  });

  it("marks successful responses", async () => {
    for (const path of ["/v1/system/version", "/openapi.json", "/llms.txt", METADATA_PATH]) {
      const res = await cors.request(path, { headers: { origin: ORIGIN } });
      expect(res.status, path).toBe(200);
      allowed(res);
    }
    const second = await cors.request("/v1/me", {
      headers: { origin: SECOND_ORIGIN, ...bearer(await token()) },
    });
    expect(second.status).toBe(200);
    allowed(second, SECOND_ORIGIN);
  });

  it.each([
    ["no credential", 401, "/v1/me", "GET", async () => ({})],
    ["a bad token", 401, "/v1/me", "GET", async () => bearer("a.b.c")],
    ["a missing scope", 403, "/v1/events", "GET", async () => bearer(await token({}, "openid"))],
    ["an unknown subject", 403, "/v1/me", "GET", async () => bearer(await token({ sub: "nobody" }))],
    ["an unknown path", 404, "/v1/nope", "GET", async () => bearer(await token())],
    ["an unmounted credential route", 404, "/v1/auth/passkey/delete-passkey", "POST", async () => ({})],
    ["an unknown well-known document", 404, "/.well-known/nope", "GET", async () => ({})],
    ["a validation problem", 400, "/v1/events?since=x", "GET", async () => bearer(await token())],
  ] as const)("marks the %s answer (%i)", async (_name, status, path, method, headers) => {
    const res = await cors.request(path, { method, headers: { origin: ORIGIN, ...(await headers()) } });
    expect(res.status).toBe(status);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    allowed(res);
  });

  it.each(["/v1/notes/n/touch", "/v1/devices/00000000-0000-7000-8000-000000000001/unlock"])(
    "marks a 413 on %s",
    async (path) => {
      const res = await cors.request(path, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ pad: "x".repeat(2 * 1024 * 1024) }),
      });
      expect(res.status).toBe(413);
      allowed(res);
    },
  );

  it("marks a 503 and a 500", async () => {
    const cold = withCors();
    local.jwksDown(true);
    try {
      const res = await cold.request("/v1/me", { headers: { origin: ORIGIN, ...bearer(await token()) } });
      expect(res.status).toBe(503);
      allowed(res);
    } finally {
      local.jwksDown(false);
    }
    const broken = createDb(t.url, { options: "-c search_path=nowhere" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await withCors({}, { db: broken.db }).request("/v1/me", {
        headers: { origin: ORIGIN, ...bearer(await token()) },
      });
      expect(res.status).toBe(500);
      allowed(res);
    } finally {
      log.mockRestore();
      await endPool(broken.pool);
    }
  });

  it("marks an event stream and the refusal before one opens", async () => {
    const res = await cors.request("/v1/events/stream", {
      headers: { origin: ORIGIN, ...bearer(await token()) },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    allowed(res);
    await res.body?.cancel();
    const head = await cors.request("/v1/events/stream", {
      method: "HEAD",
      headers: { origin: ORIGIN, ...bearer(await token()) },
    });
    expect(head.status).toBe(200);
    allowed(head);
    const refused = await cors.request("/v1/events/stream", {
      headers: { origin: ORIGIN, ...bearer(await token({}, "openid")) },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("www-authenticate")).toBe(insufficient("olliefms:events:read"));
    allowed(refused);
  });

  it.each([[{}], [{ origin: "https://evil.example.com" }]])(
    "leaves an event stream working for a caller it grants nothing, headers %j",
    async (headers) => {
      const live = withCors({}, { sseHeartbeatMs: 50 });
      const res = await live.request("/v1/events/stream", {
        headers: { ...headers, ...bearer(await token()) },
      });
      expect(res.status).toBe(200);
      expect(corsHeaders(res)).toEqual([]);
      const reader = res.body?.getReader();
      const dec = new TextDecoder();
      // The no-cursor start frame (`id: N`) comes first, then heartbeats.
      let text = "";
      while (reader && !text.includes(": keepalive")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += dec.decode(chunk.value, { stream: true });
      }
      expect(text).toContain(": keepalive");
      await reader?.cancel();
    },
  );

  it("allows every method a mounted route uses", async () => {
    const used = new Set(cors.routes.map((route) => route.method).filter((method) => method !== "ALL"));
    const res = await preflight(cors, "/v1/me", ORIGIN);
    const listed = res.headers.get("access-control-allow-methods")?.split(",") ?? [];
    expect([...used].filter((method) => !listed.includes(method.toUpperCase()))).toEqual([]);
  });

  it("is off when CORS_ORIGINS is unset", async () => {
    for (const path of ["/v1/system/version", "/openapi.json", METADATA_PATH, "/v1/me"]) {
      const res = await app.request(path, { headers: { origin: ORIGIN } });
      expect(corsHeaders(res), path).toEqual([]);
      expect(res.headers.get("vary")).toBeNull();
    }
    const res = await preflight(app, "/v1/me", ORIGIN);
    expect(res.status).toBe(401);
    expect(corsHeaders(res)).toEqual([]);
  });
});
