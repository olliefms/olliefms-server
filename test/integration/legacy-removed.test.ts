import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import {
  authFailure,
  authKnownNetwork,
  device as deviceTable,
  passkey as passkeyTable,
  principal as principalTable,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { seedCredential, seedDevice } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The legacy session bearer is gone (#18). Built-in mode accepts exactly two
// /v1 credentials: the built-in authorization server's access tokens and
// device bearers. /v1/auth/* answers 404 to everyone, before anything is
// read or resolved. External mode: test/unit/external-mode.test.ts.

const PASSWORD = "correct horse battery";
const TYPE = "https://olliefms.org/problems/";
const METADATA = "http://localhost:3000/.well-known/oauth-protected-resource";
const MALFORMED = `Bearer error="invalid_token", error_description="malformed token", resource_metadata="${METADATA}"`;
const NO_CREDENTIAL = `Bearer resource_metadata="${METADATA}"`;

let t: TestApp;
let ownerId: string;
let fleetId: string;
let danaId: string;
let owner: { token: string; headers: Record<string, string> };
let deviceHeaders: Record<string, string>;

// A session row's token, as better-auth signs it into a cookie with AUTH_SECRET.
const signedCookie = (name: string, token: string) => {
  const sig = createHmac("sha256", t.config.authSecret).update(token).digest("base64");
  return `${name}=${encodeURIComponent(`${token}.${sig}`)}`;
};

async function addPasskey(userId: string) {
  const [row] = await t.db
    .insert(passkeyTable)
    .values({
      userId,
      publicKey: "key",
      credentialID: randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    })
    .returning({ id: passkeyTable.id });
  if (!row) throw new Error("no passkey");
  return row.id;
}

const passkeysOf = async (userId: string) =>
  (await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, userId))).length;

const answer = async (res: Response) => ({
  status: res.status,
  challenge: res.headers.get("www-authenticate"),
  body: (await res.json()) as Record<string, unknown>,
});

beforeAll(async () => {
  t = await testApp();
  ownerId = (await createUser(t, { username: "olga.owner", password: PASSWORD, roles: ["owner"] })).id;
  fleetId = (await createUser(t, { username: "finn.fleet", password: PASSWORD, roles: ["fleet_manager"] }))
    .id;
  danaId = (await createUser(t, { username: "dana.dispatch", password: PASSWORD, roles: ["dispatcher"] })).id;
  owner = await accessTokenFor(t, "olga.owner");
  const seeded = await seedDevice(t.db, { enrolledBy: ownerId });
  deviceHeaders = (await seedCredential(t.db, seeded.id, new Date(Date.now() + 3_600_000))).headers;
});
afterAll(async () => {
  await t.stop();
});

describe("/v1/auth after the legacy session", () => {
  const paths: Array<[string, string]> = [
    ["POST", "/v1/auth/sign-in"],
    ["POST", "/v1/auth/sign-in/username"],
    ["GET", "/v1/auth/get-session"],
    ["GET", "/v1/auth/passkey/generate-register-options"],
    ["POST", "/v1/auth"],
    ["GET", "/v1/auth"],
    ["GET", "/v1/auth/anything"],
    ["DELETE", "/v1/auth/anything/deeper"],
    ["PUT", "/v1/auth/sign-out"],
  ];

  it("answers 404 to every method and caller, pointing at the protected-resource metadata", async () => {
    const principals = (await t.db.select().from(principalTable)).length;
    for (const [method, path] of paths) {
      for (const [who, headers] of [
        ["anonymous", {}],
        ["a token", owner.headers],
        ["a device", deviceHeaders],
        ["a bad bearer", { authorization: "Bearer nonsense" }],
      ] as const) {
        const res = await t.app.request(path, {
          method,
          headers: { ...headers, "content-type": "application/json" },
          ...(method === "GET"
            ? {}
            : { body: JSON.stringify({ username: "olga.owner", password: "wrong" }) }),
        });
        const got = await answer(res);
        expect(got.status, `${method} ${path} ${who}`).toBe(404);
        expect(got.challenge).toBeNull();
        expect(got.body).toMatchObject({
          type: `${TYPE}not-found`,
          detail:
            `No route for ${method} ${path}. Sign in at the authorization server ` +
            "(see /.well-known/oauth-protected-resource).",
        });
      }
    }
    // Nothing was charged, provisioned or read.
    expect(await t.db.select().from(authFailure)).toEqual([]);
    expect(await t.db.select().from(authKnownNetwork)).toEqual([]);
    expect((await t.db.select().from(principalTable)).length).toBe(principals);
  });

  it("reads no body: a 2 MiB one is 404, not 413", async () => {
    const res = await t.app.request("/v1/auth/sign-in", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) },
      body: "x".repeat(2 * 1024 * 1024),
    });
    expect(res.status).toBe(404);
  });
});

describe("a session as a /v1 credential", () => {
  it("refuses a session token as a bearer: 401 invalid_token on a read, a stream and a write", async () => {
    const session = await oauthKit(t).issueSession(ownerId);
    for (const value of [session, randomBytes(24).toString("base64url")]) {
      for (const [method, path] of [
        ["GET", "/v1/me"],
        ["GET", "/v1/events/stream"],
        ["POST", "/v1/devices"],
      ] as const) {
        const res = await t.app.request(path, {
          method,
          headers: { authorization: `Bearer ${value}`, "content-type": "application/json" },
          ...(method === "POST" ? { body: JSON.stringify({ truckId: randomUUID(), name: "x" }) } : {}),
        });
        const got = await answer(res);
        expect(got.status, `${method} ${path}`).toBe(401);
        expect(got.challenge).toBe(MALFORMED);
        expect(got.body.type).toBe(`${TYPE}invalid_token`);
      }
    }
  });

  it("refuses an olld_ value and a Basic header as invalid tokens", async () => {
    for (const authorization of [`Bearer olld_${"a".repeat(64)}`, "Basic dTpw"]) {
      const got = await answer(await t.app.request("/v1/me", { headers: { authorization } }));
      expect(got.status, authorization).toBe(401);
      expect(got.challenge).toBe(MALFORMED);
    }
  });

  it("ignores a session cookie: 401 unauthenticated with no error, and nothing is created", async () => {
    const session = await oauthKit(t).issueSession(ownerId);
    const devices = (await t.db.select().from(deviceTable)).length;
    for (const cookie of [
      signedCookie("better-auth.session_token", session),
      signedCookie("olliefms-idp.session_token", session),
    ]) {
      const me = await answer(await t.app.request("/v1/me", { headers: { cookie } }));
      expect(me.status, cookie).toBe(401);
      expect(me.challenge).toBe(NO_CREDENTIAL);
      expect(me.body.type).toBe(`${TYPE}unauthenticated`);
      const enrol = await t.app.request("/v1/devices", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({ truckId: randomUUID(), name: "cookie tablet" }),
      });
      expect(enrol.status, cookie).toBe(401);
    }
    expect((await t.db.select().from(deviceTable)).length).toBe(devices);
  });
});

describe("a user's own credentials", () => {
  it("are not the user's to delete without users:write", async () => {
    const own = await addPasskey(danaId);
    const dana = await accessTokenFor(t, "dana.dispatch");
    const res = await answer(
      await t.app.request(`/v1/users/${danaId}/credentials/${own}`, {
        method: "DELETE",
        headers: dana.headers,
      }),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      type: `${TYPE}insufficient_scope`,
      requiredScope: "olliefms:users:write",
    });
    expect(await passkeysOf(danaId)).toBe(1);
  });

  it("are not the user's to list without users:read", async () => {
    const dana = await accessTokenFor(t, "dana.dispatch");
    const res = await answer(
      await t.app.request(`/v1/users/${danaId}/credentials`, { headers: dana.headers }),
    );
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      type: `${TYPE}insufficient_scope`,
      requiredScope: "olliefms:users:read",
    });
  });

  it("are judged by dominance for the user's own token too", async () => {
    const own = await addPasskey(fleetId);
    // Narrowed by the client: users:write, but not the rest of the entitlement.
    const narrowed = await accessTokenFor(t, "finn.fleet", [SCOPE.usersRead, SCOPE.usersWrite]);
    const refused = await answer(
      await t.app.request(`/v1/users/${fleetId}/credentials/${own}`, {
        method: "DELETE",
        headers: narrowed.headers,
      }),
    );
    expect(refused.status).toBe(403);
    expect(refused.body.type).toBe(`${TYPE}insufficient_scope`);
    expect(refused.body.requiredScope).not.toBe("olliefms:users:write");
    expect(await passkeysOf(fleetId)).toBe(1);
    const full = await accessTokenFor(t, "finn.fleet");
    const removed = await t.app.request(`/v1/users/${fleetId}/credentials/${own}`, {
      method: "DELETE",
      headers: full.headers,
    });
    expect(removed.status).toBe(204);
    expect(await passkeysOf(fleetId)).toBe(0);
  });
});

describe("what callers see", () => {
  it("/v1/me has no scopedDown", async () => {
    const res = await t.app.request("/v1/me", { headers: owner.headers });
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("scopedDown");
  });

  it("the OpenAPI document has no /v1/auth path, no sign-in and no own-session exemption", async () => {
    const text = await (await t.app.request("/openapi.json")).text();
    const doc = JSON.parse(text) as { paths: Record<string, unknown> };
    expect(Object.keys(doc.paths).filter((path) => path.startsWith("/v1/auth"))).toEqual([]);
    expect(text).not.toContain("auth.signIn");
    expect(text).not.toContain("x-own-session-without-scope");
  });

  it("CORS exposes no session token header", async () => {
    const origin = "https://app.example.com";
    const cors = await testApp({ CORS_ORIGINS: origin });
    try {
      const res = await cors.app.request("/v1/system/version", { headers: { origin } });
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-expose-headers")).toBe(
        "WWW-Authenticate,Retry-After,Location,Content-Disposition",
      );
    } finally {
      await cors.stop();
    }
  });
});
