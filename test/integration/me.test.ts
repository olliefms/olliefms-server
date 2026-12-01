import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { roleScopes } from "../../src/auth/roles.js";
import { ALL_SCOPES, SCOPE, SCOPE_CATALOG, type Scope } from "../../src/core/auth/scopes.js";
import {
  apikey as apikeyTable,
  principal as principalTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";
const DAY = 86_400_000;

type Me = { scopes: string[]; expiresAt: string | null; displayName: string };

let address = 0;
const post = (t: TestApp, path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    },
    from(`198.51.100.${(address++ % 250) + 1}`),
  );

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function me(t: TestApp, headers: Record<string, string>): Promise<Me> {
  const res = await t.app.request("/v1/me", { headers });
  expect(res.status).toBe(200);
  return (await res.json()) as Me;
}

async function sessionExpiry(t: TestApp, token: string): Promise<string> {
  const [row] = await t.db
    .select({ expiresAt: sessionTable.expiresAt })
    .from(sessionTable)
    .where(eq(sessionTable.token, token));
  if (!row) throw new Error("no session row");
  return row.expiresAt.toISOString();
}

async function createKey(
  t: TestApp,
  userId: string,
  headers: Record<string, string>,
  body: Record<string, unknown> = {},
) {
  const res = await post(t, `/v1/users/${userId}/api-keys`, { name: "k", ...body }, headers);
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; key: string };
}

describe.each([
  ["the default prefix", {}, "olliefms:"],
  ["a custom prefix", { OIDC_SCOPE_PREFIX: "fleet.test:" }, "fleet.test:"],
  ["an empty prefix", { OIDC_SCOPE_PREFIX: "" }, ""],
])("scope names on the wire with %s", (_name, env: Record<string, string>, prefix) => {
  let t: TestApp;
  let userId: string;
  let headers: Record<string, string>;
  let token: string;

  // Catalog order, whatever order the scopes were granted or asked for in.
  const wire = (scopes: readonly Scope[]) =>
    ALL_SCOPES.filter((s) => scopes.includes(s)).map((s) => `${prefix}${s}`);

  beforeAll(async () => {
    t = await testApp(env);
    userId = (await createUser(t, { username: "dana.dispatch", password: PASSWORD, roles: ["dispatcher"] }))
      .id;
    ({ token, headers } = await signInAs(t, "dana.dispatch", PASSWORD));
  });
  afterAll(async () => {
    await t.stop();
  });

  it("reports a full session on /v1/me", async () => {
    expect(await me(t, headers)).toEqual({
      id: userId,
      username: "dana.dispatch",
      displayName: "dana.dispatch",
      kind: "user",
      scopes: wire(roleScopes("dispatcher")),
      scopePrefix: prefix,
      scopedDown: false,
      driverProfileId: null,
      expiresAt: await sessionExpiry(t, token),
      issuer: null,
    });
  });

  it("reports only a narrowed session's scopes, in catalog order", async () => {
    const asked = [SCOPE.stopsWriteSelf, SCOPE.tripsRead, SCOPE.meRead];
    const narrowed = await signInAs(t, "dana.dispatch", PASSWORD, asked);
    const body = await me(t, narrowed.headers);
    expect(body).toMatchObject({ kind: "user", scopedDown: true, scopePrefix: prefix });
    expect(body.scopes).toEqual([`${prefix}me:read`, `${prefix}trips:read`, `${prefix}stops:write:self`]);
  });

  it("answers a user who holds no scope", async () => {
    const { id } = await createUser(t, { username: "nia.nothing", password: PASSWORD, roles: [] });
    const nobody = await signInAs(t, "nia.nothing", PASSWORD);
    expect(await me(t, nobody.headers)).toMatchObject({
      id,
      kind: "user",
      scopes: [],
      scopePrefix: prefix,
      scopedDown: false,
      issuer: null,
    });
  });

  it("reports an API key, with its expiry or null", async () => {
    const dated = await createKey(t, userId, headers, {
      scopes: [SCOPE.tripsRead, SCOPE.meRead],
      expiresInDays: 7,
    });
    const [row] = await t.db.select().from(apikeyTable).where(eq(apikeyTable.id, dated.id));
    expect(row?.expiresAt).toBeInstanceOf(Date);
    expect(await me(t, bearer(dated.key))).toEqual({
      id: userId,
      username: "dana.dispatch",
      displayName: "dana.dispatch",
      kind: "user",
      scopes: [`${prefix}me:read`, `${prefix}trips:read`],
      scopePrefix: prefix,
      scopedDown: true,
      driverProfileId: null,
      expiresAt: row?.expiresAt?.toISOString(),
      issuer: null,
    });
    const lasting = await createKey(t, userId, headers);
    expect((await me(t, bearer(lasting.key))).expiresAt).toBeNull();
  });

  it("still answers 401 to an anonymous caller", async () => {
    expect((await t.app.request("/v1/me")).status).toBe(401);
    expect((await t.app.request("/v1/me", { headers: bearer("nonsense") })).status).toBe(401);
  });

  it("names the missing scope in a 403 by its wire name", async () => {
    const narrowed = await signInAs(t, "dana.dispatch", PASSWORD, [SCOPE.meRead]);
    for (const path of ["/v1/events", "/v1/events/stream"]) {
      const res = await t.app.request(path, { headers: narrowed.headers });
      expect(res.status, path).toBe(403);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer error="insufficient_scope", scope="${prefix}events:read"`,
      );
      expect(await res.json()).toEqual({
        type: "https://olliefms.org/problems/insufficient_scope",
        title: "Forbidden",
        status: 403,
        detail: `Requires scope ${prefix}events:read`,
        requiredScope: `${prefix}events:read`,
      });
    }
  });

  it("publishes the catalog on the version route", async () => {
    const res = await t.app.request("/v1/system/version");
    expect(res.status).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as {
      scopePrefix: string;
      scopes: Array<{ name: string; description: string; status: string }>;
    };
    expect(body.scopePrefix).toBe(prefix);
    expect(body.scopes.map((s) => s.name)).toEqual(ALL_SCOPES.map((s) => `${prefix}${s}`));
    const entry = (scope: Scope) => body.scopes.find((s) => s.name === `${prefix}${scope}`);
    expect(entry(SCOPE.eventsRead)).toEqual({
      name: `${prefix}events:read`,
      description: SCOPE_CATALOG[SCOPE.eventsRead].description,
      status: "active",
    });
    expect(entry(SCOPE.tripsRead)?.status).toBe("reserved");
    expect(entry(SCOPE.hosRead)?.status).toBe("backlog");
    expect(text).not.toMatch(/reserved:|BACKFILL|post-parity/);
  });

  it("serves the OpenAPI document with the same prefix", async () => {
    const doc = (await (await t.app.request("/openapi.json")).json()) as {
      "x-scope-prefix": string;
      paths: Record<string, Record<string, { "x-required-scopes"?: string[] }>>;
    };
    expect(doc["x-scope-prefix"]).toBe(prefix);
    expect(doc.paths["/v1/events"]?.get?.["x-required-scopes"]).toEqual([`${prefix}events:read`]);
  });
});

describe("/v1/me details", () => {
  let t: TestApp;
  let linkedId: string;

  beforeAll(async () => {
    t = await testApp({}, { driverProfileIdFor: async (id) => (id === linkedId ? "driver-1" : null) });
  });
  afterAll(async () => {
    await t.stop();
  });

  const signedIn = async (username: string) => {
    const { id } = await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
    return { id, ...(await signInAs(t, username, PASSWORD)) };
  };

  it("names the linked driver profile", async () => {
    const user = await signedIn("lee.linked");
    linkedId = user.id;
    expect(await me(t, user.headers)).toMatchObject({ driverProfileId: "driver-1" });
  });

  it("displays the principal's name, not one read from the user row", async () => {
    const user = await signedIn("una.named");
    const key = await createKey(t, user.id, user.headers);
    await t.db
      .update(userTable)
      .set({ username: null, name: "Una Renamed" })
      .where(eq(userTable.id, user.id));
    for (const headers of [user.headers, bearer(key.key)]) {
      const body = await me(t, headers);
      expect(body).toMatchObject({ displayName: "una.named" });
      expect(body).not.toHaveProperty("username");
    }
    await t.db
      .update(principalTable)
      .set({ displayName: "Una in the directory" })
      .where(eq(principalTable.id, user.id));
    for (const headers of [user.headers, bearer(key.key)]) {
      expect(await me(t, headers)).toMatchObject({ displayName: "Una in the directory" });
    }
  });

  it("reports the expiry this request extended the session to", async () => {
    const user = await signedIn("exa.tended");
    const soon = new Date(Date.now() + 10 * DAY);
    await t.db.update(sessionTable).set({ expiresAt: soon }).where(eq(sessionTable.userId, user.id));
    const { expiresAt } = await me(t, user.headers);
    expect(expiresAt).toBe(await sessionExpiry(t, user.token));
    expect(new Date(expiresAt ?? 0).getTime()).toBeGreaterThan(Date.now() + 29 * DAY);
  });

  it("treats a device-unlocked session as a user", async () => {
    const user = await signedIn("dev.unlocked");
    const enrolled = await post(
      t,
      "/v1/auth/device-sessions",
      { deviceName: "tablet", platform: "web", pin: "4821" },
      user.headers,
    );
    expect(enrolled.status).toBe(201);
    const unlocked = await post(t, "/v1/auth/unlock", { ...(await enrolled.json()), pin: "4821" });
    expect(unlocked.status).toBe(200);
    const { token } = (await unlocked.json()) as { token: string };
    expect(await me(t, bearer(token))).toMatchObject({
      id: user.id,
      kind: "user",
      scopedDown: false,
      expiresAt: await sessionExpiry(t, token),
      issuer: null,
    });
  });
});
