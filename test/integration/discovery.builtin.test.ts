import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetRegistry } from "../../src/actions/registry.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { registerWidgetActions } from "../helpers/widgets.js";

// The error contract, discovery and CORS in built-in mode, where no
// protected-resource document is served yet.

const PASSWORD = "correct horse battery";
const ORIGIN = "https://app.example.com";
const TYPE = "https://olliefms.org/problems/";
const insufficient = (scope: string) => `Bearer error="insufficient_scope", scope="olliefms:${scope}"`;

let t: TestApp;
let ownerId: string;
let owner: Record<string, string>;
let driverId: string;
let driver: Record<string, string>;

beforeAll(async () => {
  resetRegistry();
  registerWidgetActions();
  t = await testApp({ CORS_ORIGINS: ORIGIN });
  ownerId = (await createUser(t, { username: "olive.owner", password: PASSWORD, roles: ["owner"] })).id;
  driverId = (await createUser(t, { username: "dan.driver", password: PASSWORD, roles: ["driver"] })).id;
  owner = (await signInAs(t, "olive.owner", PASSWORD)).headers;
  driver = (await signInAs(t, "dan.driver", PASSWORD)).headers;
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

async function key(userId: string, headers: Record<string, string>, scopes: string[]) {
  const res = await post(`/v1/users/${userId}/api-keys`, { name: "k", scopes }, headers);
  expect(res.status).toBe(201);
  const { key: value } = (await res.json()) as { key: string };
  return { authorization: `Bearer ${value}` };
}

describe("discovery in built-in mode", () => {
  it("serves no protected-resource document", async () => {
    const res = await t.app.request("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ type: `${TYPE}not-found` });
  });

  it("lists neither auth.oidc nor a later capability", async () => {
    const body = (await (await t.app.request("/v1/system/version")).json()) as { capabilities: string[] };
    expect(body.capabilities).toEqual([
      "auth.api-keys",
      "auth.device-sessions",
      "events.stream",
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
    ["GET", "/v1/auth/passkey/list-user-passkeys"],
    ["POST", "/v1/auth/device-sessions"],
  ])(
    "%s %s with no usable credential is 401 unauthenticated and the bare challenge",
    async (method, path) => {
      for (const headers of [{}, { authorization: "Bearer nonsense" }, { authorization: "Bearer olld_no" }]) {
        const res = await t.app.request(path, { method, headers });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
        expect(await res.json()).toMatchObject({ type: `${TYPE}unauthenticated` });
      }
    },
  );

  it("challenges a missing scope on requireScope, action and stream routes without a metadata URL", async () => {
    const narrowed = (await signInAs(t, "olive.owner", PASSWORD, [SCOPE.meRead])).headers;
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
    // Another user's account needs the scope; so does a key on its own.
    const ownKey = await key(ownerId, owner, [SCOPE.meRead]);
    const probes = [
      ["GET", `/v1/users/${ownerId}/credentials`, driver, "users:read"],
      ["GET", `/v1/users/${ownerId}/api-keys`, driver, "users:read"],
      ["POST", `/v1/users/${ownerId}/api-keys`, driver, "users:write"],
      ["DELETE", `/v1/users/${ownerId}/credentials/${randomUUID()}`, driver, "users:write"],
      ["DELETE", `/v1/users/${ownerId}/api-keys/${randomUUID()}`, driver, "users:write"],
      ["GET", `/v1/users/${ownerId}/api-keys`, ownKey, "users:read"],
      ["GET", `/v1/users/${ownerId}/credentials`, ownKey, "users:read"],
    ] as const;
    for (const [method, path, headers, scope] of probes) {
      const res = await t.app.request(path, {
        method,
        headers: { ...headers, "content-type": "application/json" },
        ...(method === "POST" ? { body: JSON.stringify({ name: "no" }) } : {}),
      });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(insufficient(scope));
      expect(await res.json()).toMatchObject({
        type: `${TYPE}insufficient_scope`,
        requiredScope: `olliefms:${scope}`,
      });
    }
    // The user's own session still needs no scope for its own account.
    expect((await t.app.request(`/v1/users/${driverId}/credentials`, { headers: driver })).status).toBe(200);
  });

  it("leaves a wrong password and a failed unlock their own type, with no bearer challenge", async () => {
    const attempts = [
      await post("/v1/auth/sign-in", { username: "dan.driver", password: "wrong" }),
      await post("/v1/auth/sign-in", { username: "No.Such", password: "wrong" }),
      await post("/v1/auth/unlock", {
        deviceSessionId: randomUUID(),
        deviceSecret: "0".repeat(64),
        pin: "4821",
      }),
    ];
    for (const res of attempts) {
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBeNull();
      expect(await res.json()).toMatchObject({ type: `${TYPE}unauthorized` });
    }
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
    for (const path of ["/v1/auth/sign-in", "/v1/auth/device-sessions", "/v1/auth/passkey/delete-passkey"]) {
      const res = await t.app.request(path, {
        method: "OPTIONS",
        headers: { origin: ORIGIN, "access-control-request-method": "POST" },
      });
      expect(res.status, path).toBe(204);
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    }
  });

  it("marks sign-in, its failure and a guard refusal", async () => {
    // A name of its own: the limiter holds back a second failure for one name.
    const failed = await post(
      "/v1/auth/sign-in",
      { username: "cora.cors", password: "no" },
      { origin: ORIGIN },
    );
    expect(failed.status).toBe(401);
    expect(failed.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    const scoped = (await signInAs(t, "olive.owner", PASSWORD, [SCOPE.meRead])).headers;
    const refused = await t.app.request("/v1/auth/passkey/list-user-passkeys", {
      headers: { ...scoped, origin: ORIGIN },
    });
    expect(refused.status).toBe(403);
    expect(refused.headers.get("access-control-allow-origin")).toBe(ORIGIN);
  });

  it("marks a forwarded auth response and exposes the session token header", async () => {
    const res = await t.app.request("/v1/auth/get-session", { headers: { ...owner, origin: ORIGIN } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-expose-headers")).toBe(
      "WWW-Authenticate,Retry-After,Location,set-auth-token",
    );
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("leaves an unlisted origin no CORS header on a forwarded auth response", async () => {
    const res = await t.app.request("/v1/auth/get-session", {
      headers: { ...owner, origin: "https://evil.example.com" },
    });
    expect(res.status).toBe(200);
    expect([...res.headers.keys()].filter((name) => name.startsWith("access-control-"))).toEqual([]);
  });

  it("allows every method a mounted route uses", () => {
    const used = new Set(t.app.routes.map((route) => route.method).filter((method) => method !== "ALL"));
    expect([...used].sort()).toEqual(["DELETE", "GET", "POST"]);
  });
});
