import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";
import { registerWidgetActions } from "../helpers/widgets.js";

// The error contract, discovery and CORS in built-in mode, where the built-in
// identity provider is the authorization server the protected-resource document
// and every challenge name.

const PASSWORD = "correct horse battery";
const ORIGIN = "https://app.example.com";
const TYPE = "https://olliefms.org/problems/";
const METADATA = "http://localhost:3000/.well-known/oauth-protected-resource";
const insufficient = (scope: string) =>
  `Bearer error="insufficient_scope", scope="olliefms:${scope}", resource_metadata="${METADATA}"`;

let t: TestApp;
let ownerId: string;
let driverId: string;
let driver: Record<string, string>;

beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp({ CORS_ORIGINS: ORIGIN });
  ownerId = (await createUser(t, { username: "olive.owner", password: PASSWORD, roles: ["owner"] })).id;
  driverId = (await createUser(t, { username: "dan.driver", password: PASSWORD, roles: ["driver"] })).id;
  driver = (await accessTokenFor(t, "dan.driver")).headers;
});
afterAll(async () => {
  await t.stop();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    from("127.0.0.9"),
  );

describe("discovery in built-in mode", () => {
  it("serves the protected-resource document, naming the built-in issuer", async () => {
    const res = await t.app.request("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { scopes_supported: string[] };
    expect(body).toMatchObject({
      resource: "http://localhost:3000",
      authorization_servers: ["http://localhost:3000/idp"],
      bearer_methods_supported: ["header"],
    });
    expect(body.scopes_supported).toContain("olliefms:trips:read");
    // The MCP address on this origin, the API's second name: the same but for
    // resource, which an MCP client compares with the address it was given.
    const mcp = await t.app.request("/.well-known/oauth-protected-resource/mcp");
    expect(mcp.status).toBe(200);
    expect(await mcp.json()).toEqual({ ...body, resource: "http://localhost:3000/mcp" });
    expect((await t.app.request("/.well-known/oauth-protected-resource/other")).status).toBe(404);
  });

  it("lists auth.oidc and idp.builtin", async () => {
    const body = (await (await t.app.request("/v1/system/version")).json()) as { capabilities: string[] };
    expect(body.capabilities).toEqual([
      "auth.device-credentials",
      "auth.oidc",
      "events.stream",
      "idp.builtin",
      "widgets.poke",
    ]);
  });
});

describe("the error contract in built-in mode", () => {
  it.each([
    ["GET", "/v1/me"],
    ["GET", "/v1/events"],
    ["GET", "/v1/events/stream"],
    ["GET", "/v1/system/actions"],
    ["POST", "/v1/widgets/w/poke"],
    ["GET", "/v1/no-such-route"],
    ["POST", "/v1/devices"],
    ["GET", "/v1/devices"],
  ])(
    "%s %s with no credential is 401 unauthenticated, and with an unusable one 401 invalid_token, each naming the metadata",
    async (method, path) => {
      const none = await t.app.request(path, { method });
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${METADATA}"`);
      expect(await none.json()).toMatchObject({ type: `${TYPE}unauthenticated` });
      for (const authorization of ["Bearer nonsense", "Bearer olld_no", "Basic dTpw"]) {
        const res = await t.app.request(path, { method, headers: { authorization } });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe(
          `Bearer error="invalid_token", error_description="malformed token", resource_metadata="${METADATA}"`,
        );
        expect(await res.json()).toMatchObject({ type: `${TYPE}invalid_token` });
      }
    },
  );

  it("challenges a missing scope on requireScope, action and stream routes with the metadata URL", async () => {
    const narrowed = (await accessTokenFor(t, "olive.owner", [SCOPE.meRead])).headers;
    for (const [method, path, scope] of [
      ["GET", "/v1/events", "events:read"],
      ["GET", "/v1/events/stream", "events:read"],
      ["POST", "/v1/widgets/w/poke", "maintenance:delete"],
    ] as const) {
      const res = await t.app.request(path, { method, headers: narrowed });
      expect(res.status, path).toBe(403);
      expect(res.headers.get("content-type")).toBe("application/problem+json");
      expect(res.headers.get("www-authenticate")).toBe(insufficient(scope));
      expect(await res.json()).toMatchObject({
        type: `${TYPE}insufficient_scope`,
        requiredScope: `olliefms:${scope}`,
      });
    }
  });

  it("answers a user resource refused for a scope the same way", async () => {
    // A user's account needs the scope, whoever asks without it, the user
    // itself included: a driver, or an owner's token narrowed past it.
    const narrowed = (await accessTokenFor(t, "olive.owner", [SCOPE.meRead])).headers;
    const probes = [
      ["GET", `/v1/users/${ownerId}/credentials`, driver, "users:read"],
      ["DELETE", `/v1/users/${ownerId}/credentials/${randomUUID()}`, driver, "users:write"],
      ["GET", `/v1/users/${driverId}/credentials`, driver, "users:read"],
      ["DELETE", `/v1/users/${driverId}/credentials/${randomUUID()}`, driver, "users:write"],
      ["GET", `/v1/users/${driverId}/credentials`, narrowed, "users:read"],
      // #26: a narrowed token reads no passkey count on the admin record either.
      ["GET", `/v1/idp/users/${ownerId}`, narrowed, "users:read"],
    ] as const;
    for (const [method, path, headers, scope] of probes) {
      const res = await t.app.request(path, { method, headers });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(insufficient(scope));
      expect(await res.json()).toMatchObject({
        type: `${TYPE}insufficient_scope`,
        requiredScope: `olliefms:${scope}`,
      });
    }
  });

  it("leaves a failed unlock its own type, with no bearer challenge", async () => {
    const res = await post(`/v1/devices/${randomUUID()}/unlock`, { secret: "0".repeat(43) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(await res.json()).toMatchObject({ type: `${TYPE}unauthorized` });
  });

  it("ignores a credential on the public system routes", async () => {
    for (const path of ["/v1/system/version", "/v1/system/health", "/openapi.json", "/llms.txt"]) {
      const res = await t.app.request(path, { headers: { authorization: "Bearer a.b.c" } });
      expect(res.status, path).toBe(200);
    }
  });
});

describe("CORS in built-in mode", () => {
  it("answers a preflight before any body limit, guard or resolver", async () => {
    for (const path of ["/v1/auth/sign-in", "/v1/devices", "/v1/auth/passkey/delete-passkey"]) {
      const res = await t.app.request(path, {
        method: "OPTIONS",
        headers: { origin: ORIGIN, "access-control-request-method": "POST" },
      });
      expect(res.status, path).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    }
  });

  it("marks a retired /v1/auth answer and a scope refusal", async () => {
    const retired = await post(
      "/v1/auth/sign-in",
      { username: "cora.cors", password: "no" },
      { origin: ORIGIN },
    );
    expect(retired.status).toBe(404);
    expect(retired.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const scoped = (await accessTokenFor(t, "olive.owner", [SCOPE.meRead])).headers;
    const refused = await t.app.request("/v1/events", { headers: { ...scoped, origin: ORIGIN } });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });

  it("exposes no session token header, and allows no credentials", async () => {
    const owner = (await accessTokenFor(t, "olive.owner")).headers;
    const res = await t.app.request("/v1/me", { headers: { ...owner, origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "WWW-Authenticate,Retry-After,Location,Content-Disposition",
    );
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("leaves an unlisted origin no CORS header on a retired path", async () => {
    const res = await t.app.request("/v1/auth/get-session", {
      headers: { origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(404);
    expect([...res.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
  });

  it("allows every method a mounted route uses", () => {
    const used = new Set(t.app.routes.map((route) => route.method).filter((method) => method !== "ALL"));
    expect([...used].sort()).toEqual(["DELETE", "GET", "PATCH", "POST", "PUT"]);
  });
});
