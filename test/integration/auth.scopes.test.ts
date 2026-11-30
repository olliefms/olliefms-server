import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { createSessionIssuer } from "../../src/auth/betterAuth.js";
import { roleScopes } from "../../src/auth/roles.js";
import { DEFAULT_SCOPE_PREFIX, fromWire } from "../../src/core/auth/prefix.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import {
  authenticationResponse,
  createSoftwarePasskey,
  passkeyChallengeCookie,
  registrationResponse,
} from "../helpers/webauthn.js";

const PASSWORD = "correct horse battery";

let t: TestApp;

// One action per form of the requirement, so requireScope is seen over HTTP.
function registerProbe(name: string, scope: Scope) {
  registerAction({
    resource: "probes",
    name,
    scope,
    summary: name,
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name, description: name },
    policy: {
      listFilter: () => null,
      canRead: () => true,
      fieldMask: () => fields<{ id: string }>()("id"),
      canAct: () => ALLOW,
    },
    load: async () => internal({ id: "probe" }),
    handler: async (_ctx, row) => row,
  });
}

beforeAll(async () => {
  resetRegistry();
  registerProbe("plain", SCOPE.tripsRead);
  registerProbe("own", SCOPE.tripsReadSelf);
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
  resetRegistry();
});

let address = 0;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:3000", ...headers },
      body: JSON.stringify(body),
    },
    from(`198.51.100.${(address++ % 250) + 1}`),
  );

const signIn = (username: string, extra: Record<string, unknown> = {}) =>
  post("/v1/auth/sign-in", { username, password: PASSWORD, ...extra });

type SignedIn = {
  token: string;
  user: { id: string; username: string; scopes: string[] };
  scopedDown: boolean;
};
type Me = { id: string; scopes: string[]; scopedDown: boolean };

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const get = (path: string, headers: Record<string, string>) => t.app.request(path, { headers });
const sorted = (scopes: readonly string[]) => [...scopes].sort();

async function me(headers: Record<string, string>): Promise<Me> {
  const res = await get("/v1/me", headers);
  expect(res.status).toBe(200);
  const body = (await res.json()) as Me;
  // Back to catalog names. A name without the prefix becomes null and matches nothing.
  return { ...body, scopes: body.scopes.map((s) => fromWire(s, DEFAULT_SCOPE_PREFIX) as string) };
}

const newUser = (username: string, roles: Parameters<typeof createUser>[1]["roles"], extra: Scope[] = []) =>
  createUser(t, { username, password: PASSWORD, roles, extraScopes: extra });

const setRoles = (id: string, roles: string[]) =>
  t.db.update(userTable).set({ roles }).where(eq(userTable.id, id));

const sessionsOf = (userId: string) =>
  t.db.select({ scopes: sessionTable.scopes }).from(sessionTable).where(eq(sessionTable.userId, userId));

const failureRows = async (username: string) =>
  (await t.pool.query("select failures from auth_failure where key = $1", [`name:${username}`])).rows;

const mintKey = (userId: string, headers: Record<string, string>, body: Record<string, unknown> = {}) =>
  post(`/v1/users/${userId}/api-keys`, { name: "k", ...body }, headers);

async function keyHeaders(userId: string, headers: Record<string, string>, scopes?: string[]) {
  const res = await mintKey(userId, headers, scopes ? { scopes } : {});
  expect(res.status, await res.clone().text()).toBe(201);
  const created = (await res.json()) as { id: string; key: string };
  return { id: created.id, headers: bearer(created.key) };
}

describe("sign-in narrowing", () => {
  let dispatcherId: string;
  let driverId: string;
  beforeAll(async () => {
    dispatcherId = (await newUser("n.dispatch", ["dispatcher"])).id;
    driverId = (await newUser("n.driver", ["driver"])).id;
  });

  it("returns the whole entitlement and stores NULL when no scopes are asked for", async () => {
    const res = await signIn("n.dispatch");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SignedIn;
    expect(body.scopedDown).toBe(false);
    expect(body.user).not.toHaveProperty("roles");
    expect(sorted(body.user.scopes)).toEqual(sorted(roleScopes("dispatcher")));
    expect(await sessionsOf(dispatcherId)).toEqual([{ scopes: null }]);
    await t.db.delete(sessionTable).where(eq(sessionTable.userId, dispatcherId));
  });

  it("stores the requested list once each, a :self form under its plain scope included", async () => {
    const scopes = [SCOPE.stopsWriteSelf, SCOPE.tripsRead, SCOPE.stopsWriteSelf];
    const res = await signIn("n.dispatch", { scopes });
    expect(res.status).toBe(200);
    const body = (await res.json()) as SignedIn;
    const granted = [SCOPE.stopsWriteSelf, SCOPE.tripsRead];
    expect(body.scopedDown).toBe(true);
    expect(body.user.scopes).toEqual(granted);
    expect(await sessionsOf(dispatcherId)).toEqual([{ scopes: granted }]);
    const who = await me(bearer(body.token));
    // /v1/me lists them in catalog order, not the order asked for.
    expect(who).toMatchObject({ scopes: [SCOPE.tripsRead, SCOPE.stopsWriteSelf], scopedDown: true });
    expect(await me(bearer(body.token))).not.toHaveProperty("roles");
  });

  it.each([
    ["an empty list", []],
    ["a scope the user does not hold", [SCOPE.meRead, SCOPE.usersWrite]],
    ["a plain scope held only as :self", [SCOPE.tripsRead]],
  ])("refuses %s with 403, no session row and no limiter charge", async (_name, scopes) => {
    const res = await signIn("n.driver", { scopes });
    expect(res.status).toBe(403);
    expect(await sessionsOf(driverId)).toEqual([]);
    expect(await failureRows("n.driver")).toEqual([]);
  });

  it.each(["*", "trips:*", "driver", "olliefms:me:read", "me:read:self"])(
    "rejects the scope name %s with 400",
    async (scope) => {
      expect((await signIn("n.driver", { scopes: [scope] })).status).toBe(400);
      expect(await sessionsOf(driverId)).toEqual([]);
    },
  );

  // Ignoring either would hand a client that asked to be narrowed a full session.
  it.each([{ roles: ["driver"] }, { scope: "me:read" }])(
    "rejects the unknown field in %o with 400 instead of signing in unnarrowed",
    async (extra) => {
      const res = await signIn("n.driver", extra);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/validation" });
      expect(await sessionsOf(driverId)).toEqual([]);
    },
  );
});

describe("X:self never satisfies X over HTTP", () => {
  it("on a scoped route", async () => {
    await newUser("self.driver", ["driver"]);
    await newUser("self.dispatch", ["dispatcher"]);
    const driver = (await signInAs(t, "self.driver", PASSWORD)).headers;
    const dispatcher = (await signInAs(t, "self.dispatch", PASSWORD)).headers;
    expect((await post("/v1/probes/1/plain", {}, driver)).status).toBe(403);
    expect((await post("/v1/probes/1/own", {}, driver)).status).toBe(200);
    expect((await post("/v1/probes/1/plain", {}, dispatcher)).status).toBe(200);
    expect((await post("/v1/probes/1/own", {}, dispatcher)).status).toBe(200);
  });

  it("in a narrowed session on a scoped route", async () => {
    const narrowed = (await signInAs(t, "self.dispatch", PASSWORD, [SCOPE.tripsReadSelf])).headers;
    expect((await post("/v1/probes/1/plain", {}, narrowed)).status).toBe(403);
    expect((await post("/v1/probes/1/own", {}, narrowed)).status).toBe(200);
  });
});

describe("a narrowed session", () => {
  it("never exceeds the current entitlement after a demotion", async () => {
    const user = await newUser("demote.me", ["owner"]);
    const asked = [SCOPE.usersWrite, SCOPE.tripsRead, SCOPE.meRead];
    const { headers } = await signInAs(t, "demote.me", PASSWORD, asked);
    expect(sorted((await me(headers)).scopes)).toEqual(sorted(asked));
    await setRoles(user.id, ["dispatcher"]);
    expect(sorted((await me(headers)).scopes)).toEqual(sorted([SCOPE.tripsRead, SCOPE.meRead]));
    await setRoles(user.id, ["driver"]);
    expect(await me(headers)).toMatchObject({ scopes: [SCOPE.meRead], scopedDown: true });
    expect((await post("/v1/probes/1/plain", {}, headers)).status).toBe(403);
    await setRoles(user.id, []);
    expect(await me(headers)).toMatchObject({ scopes: [], scopedDown: true });
    // A promotion gives back what the session asked for and nothing more.
    await setRoles(user.id, ["owner"]);
    expect(sorted((await me(headers)).scopes)).toEqual(sorted(asked));
  });

  it("stays scopedDown when it names the whole entitlement, and credential routes refuse it", async () => {
    const user = await newUser("all.of.it", ["driver"]);
    const res = await signIn("all.of.it", { scopes: roleScopes("driver") });
    const body = (await res.json()) as SignedIn;
    expect(body.scopedDown).toBe(true);
    const headers = bearer(body.token);
    const who = await me(headers);
    expect(who.scopedDown).toBe(true);
    expect(sorted(who.scopes)).toEqual(sorted(roleScopes("driver")));
    expect((await mintKey(user.id, headers)).status).toBe(403);
    const enrol = await post(
      "/v1/auth/device-sessions",
      { deviceName: "phone", platform: "ios", pin: "4821" },
      headers,
    );
    expect(enrol.status).toBe(403);
    expect((await get("/v1/auth/passkey/generate-register-options", headers)).status).toBe(403);
    const devices = await t.db.select().from(deviceSessions).where(eq(deviceSessions.userId, user.id));
    expect(devices).toEqual([]);
  });

  it("cannot be stored as an empty list", async () => {
    const user = await newUser("empty.row", ["owner"]);
    await signInAs(t, "empty.row", PASSWORD);
    await expect(
      t.db.update(sessionTable).set({ scopes: [] }).where(eq(sessionTable.userId, user.id)),
    ).rejects.toMatchObject({ cause: { constraint: "session_scopes_not_empty" } });
    await expect(
      t.db.insert(deviceSessions).values({
        userId: user.id,
        deviceName: "x",
        platform: "ios",
        secretHash: "x",
        scopes: [],
      }),
    ).rejects.toMatchObject({ cause: { constraint: "device_sessions_scopes_not_empty" } });
  });

  // Neither writer may turn an empty list into NULL, which would be unrestricted.
  it("is refused by both session writers when the list is empty", async () => {
    const user = await newUser("empty.issue", ["owner"]);
    const issue = createSessionIssuer(t.auth, t.db);
    await expect(issue(user.id, [])).rejects.toThrow();
    await expect(issue(user.id, [], t.db, "00000000-0000-7000-8000-0000000000e1")).rejects.toThrow();
    expect(await sessionsOf(user.id)).toEqual([]);
  });
});

describe("a device unlock", () => {
  async function enrolled(username: string) {
    const user = await newUser(username, ["owner"]);
    const { headers } = await signInAs(t, username, PASSWORD);
    const res = await post(
      "/v1/auth/device-sessions",
      { deviceName: "phone", platform: "ios", pin: "4821" },
      headers,
    );
    expect(res.status).toBe(201);
    const device = (await res.json()) as { deviceSessionId: string; deviceSecret: string };
    const unlock = async () => {
      const out = await post("/v1/auth/unlock", { ...device, pin: "4821" });
      expect(out.status).toBe(200);
      return (await out.json()) as { token: string; scopedDown: boolean };
    };
    return { user, device, unlock };
  }

  const storedDevice = async (id: string) =>
    (
      await t.db
        .select({ scopes: deviceSessions.scopes })
        .from(deviceSessions)
        .where(eq(deviceSessions.id, id))
    )[0];

  it("from a full session stores NULL on the device and on the unlocked session", async () => {
    const { user, device, unlock } = await enrolled("unlock.full");
    expect(await storedDevice(device.deviceSessionId)).toEqual({ scopes: null });
    const unlocked = await unlock();
    expect(unlocked.scopedDown).toBe(false);
    expect(await sessionsOf(user.id)).toEqual([{ scopes: null }, { scopes: null }]);
  });

  it("carries the device's scopes onto the session, bounded by the current entitlement", async () => {
    const { user, device, unlock } = await enrolled("unlock.narrow");
    const asked = [SCOPE.usersWrite, SCOPE.tripsRead];
    await t.db
      .update(deviceSessions)
      .set({ scopes: asked })
      .where(eq(deviceSessions.id, device.deviceSessionId));
    await setRoles(user.id, ["dispatcher"]);
    const unlocked = await unlock();
    expect(unlocked.scopedDown).toBe(true);
    expect(await sessionsOf(user.id)).toContainEqual({ scopes: asked });
    expect(await me(bearer(unlocked.token))).toMatchObject({ scopes: [SCOPE.tripsRead], scopedDown: true });
    await setRoles(user.id, ["driver"]);
    expect(await me(bearer(unlocked.token))).toMatchObject({ scopes: [], scopedDown: true });
  });
});

describe("a passkey sign-in", () => {
  it("mints an unrestricted session, with NULL scopes", async () => {
    const user = await newUser("passkey.user", ["dispatcher"]);
    const { headers } = await signInAs(t, "passkey.user", PASSWORD);
    const registerOptions = await get("/v1/auth/passkey/generate-register-options", headers);
    const registerChallenge = ((await registerOptions.json()) as { challenge: string }).challenge;
    const passkey = createSoftwarePasskey();
    const registered = await post(
      "/v1/auth/passkey/verify-registration",
      { name: "laptop", response: registrationResponse(passkey, registerChallenge) },
      { ...headers, cookie: passkeyChallengeCookie(registerOptions) },
    );
    expect(registered.status).toBe(200);
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, user.id))).toHaveLength(1);
    await t.db.delete(sessionTable).where(eq(sessionTable.userId, user.id));

    const options = await t.app.request("/v1/auth/passkey/generate-authenticate-options");
    const challenge = ((await options.json()) as { challenge: string }).challenge;
    const auth = await post(
      "/v1/auth/passkey/verify-authentication",
      // Neither field is one the server lets a client set.
      { response: authenticationResponse(passkey, challenge), scopes: [SCOPE.meRead], roles: ["owner"] },
      { cookie: passkeyChallengeCookie(options) },
    );
    expect(auth.status).toBe(200);
    const { session } = (await auth.json()) as { session: { token: string } };
    expect(await sessionsOf(user.id)).toEqual([{ scopes: null }]);
    const who = await me(bearer(session.token));
    expect(who.scopedDown).toBe(false);
    expect(sorted(who.scopes)).toEqual(sorted(roleScopes("dispatcher")));
  });
});

describe("a user with no roles", () => {
  let id: string;
  let headers: Record<string, string>;
  beforeAll(async () => {
    id = (await newUser("nobody.yet", [])).id;
    headers = (await signInAs(t, "nobody.yet", PASSWORD)).headers;
  });

  it("is signed in and can read /v1/me", async () => {
    expect(await me(headers)).toMatchObject({ id, scopes: [], scopedDown: false });
  });

  it("gets 403, not 401, on scoped routes", async () => {
    for (const path of ["/v1/events", "/v1/events/stream"]) {
      expect((await get(path, headers)).status, path).toBe(403);
    }
    expect((await post("/v1/probes/1/own", {}, headers)).status).toBe(403);
    const other = await newUser("somebody.else", ["driver"]);
    expect((await get(`/v1/users/${other.id}/api-keys`, headers)).status).toBe(403);
  });

  it("cannot narrow to any scope", async () => {
    expect((await signIn("nobody.yet", { scopes: [SCOPE.meRead] })).status).toBe(403);
    expect((await signIn("nobody.yet", { scopes: [] })).status).toBe(403);
  });

  it("mints a key that holds nothing and cannot ask for more", async () => {
    expect((await mintKey(id, headers, { scopes: [SCOPE.meRead] })).status).toBe(403);
    const key = await keyHeaders(id, headers);
    expect(await me(key.headers)).toMatchObject({ id, scopes: [] });
    expect((await get("/v1/events", key.headers)).status).toBe(403);
  });

  it("is what an unknown role name gives", async () => {
    const user = await newUser("odd.role", ["driver"]);
    await setRoles(user.id, ["superuser"]);
    const odd = (await signInAs(t, "odd.role", PASSWORD)).headers;
    expect(await me(odd)).toMatchObject({ scopes: [] });
  });
});

describe("api key scopes", () => {
  let dispatcherId: string;
  let driverId: string;
  let dispatcher: Record<string, string>;
  let driver: Record<string, string>;
  beforeAll(async () => {
    dispatcherId = (await newUser("key.dispatch", ["dispatcher"])).id;
    driverId = (await newUser("key.driver", ["driver"])).id;
    await newUser("key.dm", ["dispatcher"], [SCOPE.usersWrite]);
    await newUser("key.lead", ["driver"], [SCOPE.usersWrite]);
    dispatcher = (await signInAs(t, "key.dispatch", PASSWORD)).headers;
    driver = (await signInAs(t, "key.driver", PASSWORD)).headers;
  });

  it("can ask for a :self form the owner and caller cover by the plain scope", async () => {
    const key = await keyHeaders(dispatcherId, dispatcher, [SCOPE.stopsWriteSelf]);
    expect(await me(key.headers)).toMatchObject({ scopes: [SCOPE.stopsWriteSelf], scopedDown: true });
  });

  it("cannot ask for a plain scope the owner holds only as :self", async () => {
    expect((await mintKey(driverId, driver, { scopes: [SCOPE.tripsRead] })).status).toBe(403);
  });

  it("cannot ask for a plain scope the caller holds only as :self", async () => {
    const lead = (await signInAs(t, "key.lead", PASSWORD)).headers;
    const res = await mintKey(dispatcherId, lead, { scopes: [SCOPE.tripsRead] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ detail: "A key cannot exceed the caller's scopes" });
  });

  it("defaults to the owner scopes the caller covers", async () => {
    const dm = (await signInAs(t, "key.dm", PASSWORD)).headers;
    const key = await keyHeaders(driverId, dm);
    // A dispatcher covers a driver's :self scopes except positions and settlements,
    // where it holds no plain scope that writes or reads them.
    const withheld: string[] = [SCOPE.positionsWriteSelf, SCOPE.driverSettlementsReadSelf];
    const expected = roleScopes("driver").filter((s) => !withheld.includes(s));
    expect(sorted((await me(key.headers)).scopes)).toEqual(sorted(expected));
    const lead = (await signInAs(t, "key.lead", PASSWORD)).headers;
    const narrow = await keyHeaders(dispatcherId, lead);
    expect(sorted((await me(narrow.headers)).scopes)).toEqual(
      sorted([SCOPE.meRead, SCOPE.meWrite, SCOPE.notificationsRead, SCOPE.notificationsWrite]),
    );
  });

  it("is bounded on every request by what the owner holds now", async () => {
    const user = await newUser("key.shrink", ["dispatcher"]);
    const headers = (await signInAs(t, "key.shrink", PASSWORD)).headers;
    const key = await keyHeaders(user.id, headers, [SCOPE.tripsRead, SCOPE.stopsWriteSelf]);
    await setRoles(user.id, ["driver"]);
    expect(await me(key.headers)).toMatchObject({ scopes: [SCOPE.stopsWriteSelf] });
    expect((await post("/v1/probes/1/plain", {}, key.headers)).status).toBe(403);
    await setRoles(user.id, []);
    expect(await me(key.headers)).toMatchObject({ scopes: [] });
  });

  it("never turns a stored :self name into the plain scope", async () => {
    const key = await keyHeaders(dispatcherId, dispatcher, [SCOPE.tripsReadSelf]);
    await t.db
      .update(apikeyTable)
      .set({ metadata: JSON.stringify({ scopes: [SCOPE.tripsReadSelf, "me:read:self"] }) })
      .where(eq(apikeyTable.id, key.id));
    expect(await me(key.headers)).toMatchObject({ scopes: [SCOPE.tripsReadSelf] });
    expect((await post("/v1/probes/1/plain", {}, key.headers)).status).toBe(403);
  });
});

describe("events routes need events:read", () => {
  it("answers 401 to an anonymous caller", async () => {
    for (const path of ["/v1/events", "/v1/events/stream"]) {
      expect((await t.app.request(path)).status, path).toBe(401);
    }
    expect((await t.app.request("/v1/events/stream", { method: "HEAD" })).status).toBe(401);
  });

  it("answers 403 to a user, a narrowed session and a key without the scope", async () => {
    const driverId = (await newUser("ev.driver", ["driver"])).id;
    const ownerId = (await newUser("ev.owner", ["owner"])).id;
    const driver = (await signInAs(t, "ev.driver", PASSWORD)).headers;
    const narrowed = (await signInAs(t, "ev.owner", PASSWORD, [SCOPE.meRead])).headers;
    const full = (await signInAs(t, "ev.owner", PASSWORD)).headers;
    const key = await keyHeaders(ownerId, full, [SCOPE.meRead]);
    const driverKey = await keyHeaders(driverId, driver);
    for (const headers of [driver, narrowed, key.headers, driverKey.headers]) {
      for (const path of ["/v1/events", "/v1/events/stream"]) {
        const res = await get(path, headers);
        expect(res.status, path).toBe(403);
        expect(await res.json()).toMatchObject({
          detail: `Requires scope ${DEFAULT_SCOPE_PREFIX}${SCOPE.eventsRead}`,
        });
      }
      const head = await t.app.request("/v1/events/stream", { method: "HEAD", headers });
      expect(head.status).toBe(403);
    }
    const reader = await keyHeaders(ownerId, full, [SCOPE.eventsRead]);
    expect((await get("/v1/events", reader.headers)).status).toBe(200);
    expect((await get("/v1/events", full)).status).toBe(200);
  });
});
