import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { DEFAULT_SCOPE_PREFIX, fromWire } from "../../src/core/auth/prefix.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { user as userTable } from "../../src/db/schema/index.js";
import { roleScopes } from "../../src/idp/roles.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Scopes over HTTP, with access tokens from the built-in authorization server.
// What a token may carry (requested ∩ entitled ∩ the client's) is the
// authorization server's rule: test/idp/oauth-flows.test.ts.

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

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

type Me = { id: string; scopes: string[] };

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

describe("X:self never satisfies X over HTTP", () => {
  it("on a scoped route", async () => {
    await newUser("self.driver", ["driver"]);
    await newUser("self.dispatch", ["dispatcher"]);
    const driver = (await accessTokenFor(t, "self.driver")).headers;
    const dispatcher = (await accessTokenFor(t, "self.dispatch")).headers;
    expect((await post("/v1/probes/1/plain", {}, driver)).status).toBe(403);
    expect((await post("/v1/probes/1/own", {}, driver)).status).toBe(200);
    expect((await post("/v1/probes/1/plain", {}, dispatcher)).status).toBe(200);
    expect((await post("/v1/probes/1/own", {}, dispatcher)).status).toBe(200);
  });

  it("in a token narrowed to the :self form on a scoped route", async () => {
    const narrowed = (await accessTokenFor(t, "self.dispatch", [SCOPE.tripsReadSelf])).headers;
    expect((await post("/v1/probes/1/plain", {}, narrowed)).status).toBe(403);
    expect((await post("/v1/probes/1/own", {}, narrowed)).status).toBe(200);
  });
});

describe("a demotion", () => {
  it("reaches a new token at once, and one already issued when it expires", async () => {
    const user = await newUser("demote.me", ["owner"]);
    const asked = [SCOPE.usersWrite, SCOPE.tripsRead, SCOPE.meRead];
    const { headers } = await accessTokenFor(t, "demote.me", asked);
    expect(sorted((await me(headers)).scopes)).toEqual(sorted(asked));
    await setRoles(user.id, ["dispatcher"]);
    // The accepted gap (plan §2.1, §4.4): an issued token keeps its scopes
    // until exp, at most one access-token lifetime.
    expect(sorted((await me(headers)).scopes)).toEqual(sorted(asked));
    const fresh = await accessTokenFor(t, "demote.me", asked);
    expect(sorted((await me(fresh.headers)).scopes)).toEqual(sorted([SCOPE.tripsRead, SCOPE.meRead]));
    const whole = await accessTokenFor(t, "demote.me");
    expect(sorted((await me(whole.headers)).scopes)).toEqual(sorted(roleScopes("dispatcher")));
  });
});

describe("a user with no roles", () => {
  it("gets no token: the authorization server answers access_denied", async () => {
    await newUser("nobody.yet", []);
    await expect(accessTokenFor(t, "nobody.yet", [SCOPE.meRead])).rejects.toThrow(/denied/);
  });

  it("is what an unknown role name gives", async () => {
    const user = await newUser("odd.role", ["driver"]);
    await setRoles(user.id, ["superuser"]);
    await expect(accessTokenFor(t, "odd.role", [SCOPE.meRead])).rejects.toThrow(/denied/);
  });
});

describe("events routes need events:read", () => {
  it("answers 401 to an anonymous caller", async () => {
    for (const path of ["/v1/events", "/v1/events/stream"]) {
      expect((await t.app.request(path)).status, path).toBe(401);
    }
    expect((await t.app.request("/v1/events/stream", { method: "HEAD" })).status).toBe(401);
  });

  it("answers 403 to a user and a narrowed token without the scope", async () => {
    await newUser("ev.driver", ["driver"]);
    await newUser("ev.owner", ["owner"]);
    const driver = (await accessTokenFor(t, "ev.driver")).headers;
    const narrowed = (await accessTokenFor(t, "ev.owner", [SCOPE.meRead])).headers;
    const full = (await accessTokenFor(t, "ev.owner")).headers;
    for (const headers of [driver, narrowed]) {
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
    const reader = (await accessTokenFor(t, "ev.owner", [SCOPE.eventsRead])).headers;
    expect((await get("/v1/events", reader)).status).toBe(200);
    expect((await get("/v1/events", full)).status).toBe(200);
  });
});
