import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import {
  accountLink,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/auth.js";
import { oauthConsent, oauthRefreshToken } from "../../src/db/schema/idp.js";
import { adminAudit, principal as principalTable } from "../../src/db/schema/index.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashToken } from "../../src/idp/links.js";

import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, SECRETS } from "../helpers/cli.js";
import { seedDevice, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor, signInWithPassword } from "../helpers/tokens.js";

// /v1/idp/users: the built-in accounts over HTTP. Reads need users:read,
// changes users:write and the dominance rule (src/policy/accounts.ts); every
// change is the CLI's own operation, audited with os_user "(api)".

const TYPE = "https://olliefms.org/problems/";

let t: TestApp;
let ids: Record<string, string>;
let as: Record<string, Record<string, string>>;

type Json = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  headers: Record<string, string> | null,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await t.app.request(path, {
    method,
    headers: {
      ...(headers ?? {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...extra,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { res, status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

const audits = (command: string, target?: string) =>
  t.db
    .select()
    .from(adminAudit)
    .where(and(eq(adminAudit.command, command), target ? eq(adminAudit.target, target) : undefined));

async function make(username: string, roles: Parameters<typeof createUser>[1]["roles"]) {
  const id = (await createUser(t, { username, password: SECRETS.first, roles })).id;
  return id;
}

beforeAll(async () => {
  t = await testApp();
  ids = {
    olive: await make("olive", ["owner"]),
    otto: await make("otto", ["owner"]),
    fiona: await make("fiona", ["fleet_manager"]),
    dan: await make("dan", ["dispatcher"]),
    drew: await make("drew", ["driver"]),
  };
  as = {
    olive: (await accessTokenFor(t, "olive")).headers,
    fiona: (await accessTokenFor(t, "fiona")).headers,
    dan: (await accessTokenFor(t, "dan")).headers,
    drew: (await accessTokenFor(t, "drew")).headers,
  };
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("who may call", () => {
  it("needs a credential, users:read to read and users:write to change; a device is refused", async () => {
    expect((await call("GET", "/v1/idp/users", null)).status).toBe(401);
    const driver = await call("GET", "/v1/idp/users", as.drew ?? null);
    expect(driver.status).toBe(403);
    expect(driver.body.requiredScope).toBe("olliefms:users:read");
    const dispatcher = await call("POST", `/v1/idp/users/${ids.drew}/disable`, as.dan ?? null);
    expect(dispatcher.status).toBe(403);
    expect(dispatcher.body.requiredScope).toBe("olliefms:users:write");
    // One holding the scopes anyway is refused too: devices.forged.test.ts.
    const device = await seedDevice(t.db, { enrolledBy: ids.olive ?? "" });
    const { headers } = await unlock(t.app, device.id, device.secret);
    const refused = await auditDuring(t, () => call("GET", "/v1/idp/users", headers));
    expect(refused.result.status).toBe(403);
    expect(refused.result.body.type).toBe(`${TYPE}insufficient_scope`);
    expect((await call("POST", `/v1/idp/users/${ids.drew}/enable`, headers)).status).toBe(403);
    expect(refused.rows).toEqual([]);
  });
});

describe("reading", () => {
  it("lists by id with filters and pages, and reads one with its credential counts", async () => {
    const all = await call("GET", "/v1/idp/users?limit=2", as.fiona ?? null);
    expect(all.status).toBe(200);
    const items = all.body.items as Json[];
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ username: "olive", roles: ["owner"], status: "active" });
    expect(items[0]?.scopes).toContain("olliefms:system:admin");
    const next = await call("GET", `/v1/idp/users?limit=2&cursor=${all.body.nextCursor}`, as.fiona ?? null);
    expect((next.body.items as Json[])[0]?.username).toBe("fiona");
    const owners = await call("GET", "/v1/idp/users?role=owner", as.fiona ?? null);
    expect((owners.body.items as Json[]).map((u) => u.username)).toEqual(["olive", "otto"]);
    const named = await call("GET", "/v1/idp/users?username=dan", as.fiona ?? null);
    expect((named.body.items as Json[]).map((u) => u.id)).toEqual([ids.dan]);
    const one = await call("GET", `/v1/idp/users/${ids.dan?.toUpperCase()}`, as.fiona ?? null);
    expect(one.body).toMatchObject({
      id: ids.dan,
      principalId: ids.dan,
      username: "dan",
      email: null,
      hasPassword: true,
      passkeys: 0,
      sessions: 1,
    });
    expect((await call("GET", "/v1/idp/users/dan", as.fiona ?? null)).status).toBe(404);
    expect((await call("GET", "/v1/idp/users?status=nope", as.fiona ?? null)).status).toBe(400);
  });
});

describe("creating", () => {
  it("creates a user with a principal, audited with the caller", async () => {
    const { result, rows } = await auditDuring(t, () =>
      call("POST", "/v1/idp/users", as.fiona ?? null, {
        username: "nell",
        roles: ["dispatcher"],
        extraScopes: ["olliefms:pay:read"],
        email: "Nell@Example.com",
        password: SECRETS.second,
      }),
    );
    expect(result.status).toBe(201);
    expect(result.body).toMatchObject({
      username: "nell",
      email: "nell@example.com",
      roles: ["dispatcher"],
      extraScopes: ["olliefms:pay:read"],
    });
    const id = result.body.id as string;
    expect((await t.db.select().from(principalTable).where(eq(principalTable.id, id))).length).toBe(1);
    await signInWithPassword(t, "nell", SECRETS.second);
    expect(rows).toMatchObject([
      {
        command: "user add",
        result: "ok",
        osUser: "(api)",
        actorPrincipalId: ids.fiona,
        target: id,
        detail: {
          username: "nell",
          roles: ["dispatcher"],
          extraScopes: ["pay:read"],
          credentialKind: "token",
        },
      },
    ]);
  });

  it.each([
    ["a reserved address", { email: "x@local.invalid" }, 422, "reserved-email"],
    ["system:admin as an extra scope", { extraScopes: ["olliefms:system:admin"] }, 422, "owner-only-scope"],
    [
      "users:write without allowPrivileged",
      { extraScopes: ["olliefms:users:write"] },
      422,
      "privileged-scope",
    ],
    ["an unknown scope", { extraScopes: ["olliefms:nope:x"] }, 422, "unknown-scope"],
    ["an unprefixed scope", { extraScopes: ["trips:read"] }, 422, "unknown-scope"],
    ["a short password", { password: "short" }, 422, "password-length"],
    ["a taken username", { username: "dan" }, 409, "username-taken"],
    ["the owner role, without system:admin", { roles: ["owner"] }, 403, "insufficient_scope"],
    [
      "a scope the caller lacks",
      { extraScopes: ["olliefms:system:admin"], roles: ["driver"] },
      422,
      "owner-only-scope",
    ],
  ])("refuses %s", async (_, change, status, slug) => {
    const { result, rows } = await auditDuring(t, () =>
      call("POST", "/v1/idp/users", as.fiona ?? null, { username: "refused", roles: ["driver"], ...change }),
    );
    expect(result.status).toBe(status);
    expect(result.body.type).toBe(`${TYPE}${slug}`);
    if (slug === "insufficient_scope") expect(result.body.requiredScope).toBe("olliefms:system:admin");
    expect(await t.db.select().from(userTable).where(eq(userTable.username, "refused"))).toEqual([]);
    // A refusal after the scope check is audited; a body that fails its shape is not.
    if (slug !== "unknown-scope") {
      expect(rows).toMatchObject([
        { command: "user add", result: "refused", actorPrincipalId: ids.fiona, detail: { refusal: slug } },
      ]);
    }
  });

  it("refuses a body that is not the right shape, before anything else", async () => {
    for (const body of [
      { username: "x", roles: ["driver"] },
      { username: "valid", roles: [] },
      { username: "valid", roles: ["king"] },
      { username: "valid", roles: ["driver"], extra: 1 },
      { username: "valid", roles: ["driver"], emailVerified: true },
    ]) {
      const { result, rows } = await auditDuring(t, () =>
        call("POST", "/v1/idp/users", as.fiona ?? null, body),
      );
      expect(result.status, JSON.stringify(body)).toBe(400);
      expect(rows).toEqual([]);
    }
  });

  it("lets an owner create an owner", async () => {
    const res = await call("POST", "/v1/idp/users", as.olive ?? null, { username: "oona", roles: ["owner"] });
    expect(res.status).toBe(201);
    ids.oona = res.body.id as string;
  });
});

describe("disable and enable", () => {
  it("disables both statuses, signs out with consents, and stops the user's token at once", async () => {
    const victim = await make("vic", ["dispatcher"]);
    const kit = oauthKit(t);
    const client = await kit.client({ authMethod: "none", firstParty: true });
    const cookie = kit.idpCookie(await kit.issueSession(victim));
    const tokens = await kit.codeFlow({
      cookie,
      clientId: client.clientId,
      scope: "offline_access olliefms:trips:read",
    });
    await t.db
      .insert(oauthConsent)
      .values({ clientId: client.clientId, userId: victim, scopes: ["openid"], createdAt: new Date() });
    const before = await t.app.request("/v1/me", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(before.status).toBe(200);
    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/users/${victim}/disable`, as.fiona ?? null, { reason: "left" }),
    );
    expect(result.status).toBe(200);
    expect(result.body.user).toMatchObject({
      status: "disabled",
      userStatus: "disabled",
      principalStatus: "disabled",
    });
    expect(result.body.revoked).toMatchObject({ sessions: 1, refreshTokens: 1, consents: 1 });
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.userId, victim))).toEqual([]);
    expect(await t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, victim))).toEqual(
      [],
    );
    const after = await t.app.request("/v1/me", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(after.status).toBe(403);
    expect(((await after.json()) as Json).type).toBe(`${TYPE}principal_disabled`);
    expect(rows).toMatchObject([
      {
        command: "user disable",
        result: "ok",
        osUser: "(api)",
        detail: { reason: "left", credentialKind: "token" },
      },
    ]);
    const on = await call("POST", `/v1/idp/users/${victim}/enable`, as.fiona ?? null);
    expect(on.body.user).toMatchObject({ status: "active", userStatus: "active", principalStatus: "active" });
  });

  it("refuses the caller's own account, an owner's without system:admin, and an unknown id", async () => {
    const self = await call("POST", `/v1/idp/users/${ids.fiona}/disable`, as.fiona ?? null);
    expect(self.status).toBe(409);
    expect(self.body.type).toBe(`${TYPE}cannot_disable_self`);
    const owner = await call("POST", `/v1/idp/users/${ids.olive}/disable`, as.fiona ?? null);
    expect(owner.status).toBe(403);
    expect(owner.body.requiredScope).toBe("olliefms:system:admin");
    const enableOwner = await call("POST", `/v1/idp/users/${ids.olive}/enable`, as.fiona ?? null);
    expect(enableOwner.status).toBe(403);
    const { result, rows } = await auditDuring(t, () =>
      call("POST", "/v1/idp/users/not-an-id/disable", as.fiona ?? null),
    );
    expect(result.status).toBe(404);
    expect(rows).toMatchObject([{ command: "user disable", result: "refused", target: null }]);
  });

  it("never disables the last active owner, even when two owners disable each other at once", async () => {
    // oona is disabled first, leaving olive and otto.
    expect((await call("POST", `/v1/idp/users/${ids.oona}/disable`, as.olive ?? null)).status).toBe(200);
    const otto = (await accessTokenFor(t, "otto")).headers;
    const [a, b] = await Promise.all([
      call("POST", `/v1/idp/users/${ids.otto}/disable`, as.olive ?? null),
      call("POST", `/v1/idp/users/${ids.olive}/disable`, otto),
    ]);
    // The second to run acts for an account the first has just disabled.
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    expect([a, b].find((r) => r.status === 403)?.body.type).toBe(`${TYPE}principal_disabled`);
    const active = await t.db
      .select()
      .from(userTable)
      .where(and(inArray(userTable.id, [ids.olive ?? "", ids.otto ?? ""]), eq(userTable.status, "active")));
    expect(active).toHaveLength(1);
    // Put both back, through the CLI (the host's break-glass).
    for (const name of ["olive", "otto"]) expect((await cli(t, ["user", "enable", name])).code).toBe(0);
    as.olive = (await accessTokenFor(t, "olive")).headers;
  });
});

describe("signing out", () => {
  const live = async (id: string) => {
    const { body } = await call("GET", `/v1/idp/users/${id}`, as.olive ?? null);
    return { sessions: body.sessions, signIns: body.signIns };
  };

  it("counts what is signed in now, and ends all of it", async () => {
    const id = await make("lena", ["driver"]);
    const kit = oauthKit(t);
    const { clientId } = await kit.client({ authMethod: "none", firstParty: true });
    const signIn = async () => {
      const token = await kit.issueSession(id);
      const tokens = await kit.codeFlow({
        cookie: kit.idpCookie(token),
        clientId,
        scope: "offline_access olliefms:me:read",
      });
      return { token, refresh: tokens.refresh_token ?? "" };
    };
    expect(await live(id)).toEqual({ sessions: 0, signIns: 0 });
    const phone = await signIn();
    const laptop = await signIn();
    const old = await signIn();
    // Each app stands on its session: three sign-ins, not six.
    expect(await live(id)).toEqual({ sessions: 3, signIns: 3 });

    const past = new Date(Date.now() - 60_000);
    // Idle too long; past the absolute limit; and one whose app's grant ran out too.
    await t.db.update(sessionTable).set({ expiresAt: past }).where(eq(sessionTable.token, phone.token));
    await t.db
      .update(sessionTable)
      .set({ createdAt: new Date(Date.now() - 91 * 86_400_000) })
      .where(eq(sessionTable.token, laptop.token));
    const [ended] = await t.db.delete(sessionTable).where(eq(sessionTable.token, old.token)).returning();
    expect(ended).toBeDefined();
    expect(await live(id)).toEqual({ sessions: 0, signIns: 3 });
    // The count is true: such an app does renew, and a used token is not one more.
    const renewed = await kit.refresh(phone.refresh, clientId);
    expect(renewed.res.status).toBe(200);
    expect(await live(id)).toEqual({ sessions: 0, signIns: 3 });
    await t.db
      .update(oauthRefreshToken)
      .set({ expiresAt: past })
      .where(and(eq(oauthRefreshToken.userId, id), isNull(oauthRefreshToken.sessionId)));
    expect(await live(id)).toEqual({ sessions: 0, signIns: 2 });
    await kit.issueSession(id);
    expect(await live(id)).toEqual({ sessions: 1, signIns: 3 });

    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/users/${id}/sign-out`, as.fiona ?? null),
    );
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ user: { id, status: "active" }, revoked: { sessions: 3 } });
    expect(rows).toEqual([
      expect.objectContaining({
        command: "user sessions revoke",
        target: id,
        osUser: "(api)",
        actorPrincipalId: ids.fiona,
        result: "ok",
        detail: expect.objectContaining({ userId: id, credentialKind: "token" }),
      }),
    ]);
    expect(await live(id)).toEqual({ sessions: 0, signIns: 0 });
    expect((await kit.refresh(String(renewed.body.refresh_token), clientId)).res.status).toBe(400);
    // The account still works.
    expect((await signIn()).refresh).not.toBe("");
  });

  it("follows the dominance rule, and lets a caller sign itself out", async () => {
    const path = (id: string | undefined) => `/v1/idp/users/${id}/sign-out`;
    const owner = await call("POST", path(ids.olive), as.fiona ?? null);
    expect(owner.status).toBe(403);
    expect(owner.body.requiredScope).toMatch(/^olliefms:/);
    expect((await call("POST", path(ids.drew), as.dan ?? null)).status).toBe(403);
    expect((await call("POST", path("nobody"), as.olive ?? null)).status).toBe(404);
    const self = await make("selma", ["fleet_manager"]);
    const { headers } = await accessTokenFor(t, "selma");
    const done = await call("POST", path(self), headers, undefined, { "idempotency-key": "out-1" });
    expect(done.status).toBe(200);
    expect(done.body.revoked).toMatchObject({ sessions: 1 });
    expect(await live(self)).toEqual({ sessions: 0, signIns: 0 });
    // A retry replays the answer and leaves a sign-in made since alone.
    await oauthKit(t).issueSession(self);
    const again = await call("POST", path(self), headers, undefined, { "idempotency-key": "out-1" });
    expect(again.body).toEqual(done.body);
    expect(await live(self)).toEqual({ sessions: 1, signIns: 1 });
  });

  it("leaves out a grant that lost offline_access once its session is over", async () => {
    const id = await make("nora", ["driver"]);
    const kit = oauthKit(t);
    const { clientId } = await kit.client({ authMethod: "none", firstParty: true });
    const token = await kit.issueSession(id);
    const first = await kit.codeFlow({
      cookie: kit.idpCookie(token),
      clientId,
      scope: "offline_access olliefms:me:read",
    });
    const refresh = (value: unknown) =>
      kit.tokenRequest({
        grant_type: "refresh_token",
        refresh_token: String(value),
        client_id: clientId,
        scope: "olliefms:me:read",
      });
    const narrowed = await refresh(first.refresh_token);
    expect(narrowed.res.status).toBe(200);
    expect(narrowed.body.refresh_token).toBeDefined();
    expect(await live(id)).toEqual({ sessions: 1, signIns: 1 });
    await t.db.delete(sessionTable).where(eq(sessionTable.token, token));
    expect(await live(id)).toEqual({ sessions: 0, signIns: 0 });
    expect((await refresh(narrowed.body.refresh_token)).res.status).toBe(400);
  });
});

describe("roles and scopes", () => {
  it("replaces roles under the dominance rule, both sides", async () => {
    const id = await make("rory", ["driver"]);
    const up = await call("PUT", `/v1/idp/users/${id}/roles`, as.fiona ?? null, { roles: ["fleet_manager"] });
    expect(up.status).toBe(200);
    expect(up.body.roles).toEqual(["fleet_manager"]);
    const owner = await call("PUT", `/v1/idp/users/${id}/roles`, as.fiona ?? null, { roles: ["owner"] });
    expect(owner.status).toBe(403);
    expect(owner.body.requiredScope).toBe("olliefms:system:admin");
    // A dispatcher-scoped token cannot touch a fleet manager, even to demote one.
    const kit = oauthKit(t);
    const client = await kit.client({ authMethod: "none", firstParty: true });
    const narrowed = await kit.codeFlow({
      cookie: kit.idpCookie(await kit.issueSession(ids.olive ?? "")),
      clientId: client.clientId,
      scope: "olliefms:users:read olliefms:users:write olliefms:trips:read",
    });
    const down = await call(
      "PUT",
      `/v1/idp/users/${id}/roles`,
      { authorization: `Bearer ${narrowed.access_token}` },
      {
        roles: ["driver"],
      },
    );
    expect(down.status).toBe(403);
    expect(down.body.type).toBe(`${TYPE}insufficient_scope`);
    const rows = await audits("user role set", id);
    expect(rows.at(-1)).toMatchObject({ result: "refused", detail: { credentialKind: "token" } });
    // An owner may grant and take the owner role, but not from the last active owner.
    expect(
      (await call("PUT", `/v1/idp/users/${id}/roles`, as.olive ?? null, { roles: ["owner"] })).status,
    ).toBe(200);
    expect(
      (await call("PUT", `/v1/idp/users/${id}/roles`, as.olive ?? null, { roles: ["driver"] })).status,
    ).toBe(200);
  });

  it("refuses to take the owner role from the last active owner", async () => {
    await cli(t, ["user", "disable", "otto"]);
    try {
      const res = await call("PUT", `/v1/idp/users/${ids.olive}/roles`, as.olive ?? null, {
        roles: ["fleet_manager"],
      });
      expect(res.status).toBe(409);
      expect(res.body.type).toBe(`${TYPE}last_owner`);
    } finally {
      await cli(t, ["user", "enable", "otto"]);
    }
  });

  it("replaces extra scopes, dropping stored values outside the catalog", async () => {
    const id = await make("sam", ["driver"]);
    await t.db
      .update(userTable)
      .set({ extraScopes: ["legacy:thing"] })
      .where(eq(userTable.id, id));
    const set = await call("PUT", `/v1/idp/users/${id}/scopes`, as.fiona ?? null, {
      scopes: ["olliefms:pay:read"],
    });
    expect(set.status).toBe(200);
    expect(set.body.extraScopes).toEqual(["olliefms:pay:read"]);
    expect((await t.db.select().from(userTable).where(eq(userTable.id, id)))[0]?.extraScopes).toEqual([
      "pay:read",
    ]);
    expect((await audits("user scope set", id)).at(-1)?.detail).toMatchObject({
      scopes: ["pay:read"],
      before: ["legacy:thing"],
      after: ["pay:read"],
    });
    const privileged = await call("PUT", `/v1/idp/users/${id}/scopes`, as.fiona ?? null, {
      scopes: ["olliefms:users:write"],
    });
    expect(privileged.body.type).toBe(`${TYPE}privileged-scope`);
    const allowed = await call("PUT", `/v1/idp/users/${id}/scopes`, as.fiona ?? null, {
      scopes: ["olliefms:users:write"],
      allowPrivileged: true,
    });
    expect(allowed.status).toBe(200);
    // A dispatcher-scoped caller holding users:write cannot grant what it lacks.
    await t.db
      .update(userTable)
      .set({ extraScopes: ["users:write", "users:read"] })
      .where(eq(userTable.id, ids.dan ?? ""));
    const dan = (await accessTokenFor(t, "dan")).headers;
    const lacking = await call("PUT", `/v1/idp/users/${id}/scopes`, dan, { scopes: ["olliefms:pay:write"] });
    expect(lacking.status).toBe(403);
    await t.db
      .update(userTable)
      .set({ extraScopes: [] })
      .where(eq(userTable.id, ids.dan ?? ""));
  });
});

describe("passwords", () => {
  it("sets a password and signs the user out; refuses a bad length", async () => {
    const id = await make("pat", ["driver"]);
    await accessTokenFor(t, "pat");
    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/users/${id}/password`, as.fiona ?? null, { password: SECRETS.third }),
    );
    expect(result.status).toBe(200);
    expect(result.body.revoked).toMatchObject({ sessions: 1 });
    await signInWithPassword(t, "pat", SECRETS.third);
    expect(rows).toMatchObject([{ command: "user password set", result: "ok" }]);
    const short = await call("POST", `/v1/idp/users/${id}/password`, as.fiona ?? null, { password: "short" });
    expect(short.status).toBe(422);
    expect(short.body.type).toBe(`${TYPE}password-length`);
  });

  it("refuses a password while local sign-in is off", async () => {
    const config = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: "http://localhost:3000",
      RP_ID: "localhost",
      AUTH_LOCAL_SIGNIN: "false",
      RATE_LIMIT: "off",
    });
    const builtin = createBuiltinAccounts({ db: t.db, config, authServer: createAuthServer(t.db, config) });
    const app = buildApp({
      db: t.db,
      builtin,
      config,
      version: "test",
      driverProfileIdFor: async () => null,
      eventBus: t.eventBus,
      notificationBus: t.notificationBus,
    });
    // The same database and signing key: the main app's token verifies here.
    const { token } = await accessTokenFor(t, "fiona");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const post = (path: string, body: unknown) =>
      app.request(path, { method: "POST", headers, body: JSON.stringify(body) });
    const set = await post(`/v1/idp/users/${ids.drew}/password`, { password: SECRETS.third });
    expect(set.status).toBe(409);
    expect(((await set.json()) as Json).type).toBe(`${TYPE}local-sign-in-disabled`);
    const link = await post(`/v1/idp/users/${ids.drew}/links`, { purpose: "password-reset" });
    expect(link.status).toBe(409);
    const create = await post("/v1/idp/users", {
      username: "nopass",
      roles: ["driver"],
      password: SECRETS.third,
    });
    expect(create.status).toBe(409);
    // A passkey link is the way in then.
    expect((await post(`/v1/idp/users/${ids.drew}/links`, { purpose: "passkey-enrol" })).status).toBe(201);
  });
});

describe("links", () => {
  it("returns the link once with no-store, stores only its hash, and audits neither", async () => {
    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/users/${ids.drew}/links`, as.fiona ?? null, {
        purpose: "password-reset",
        ttlSeconds: 600,
      }),
    );
    expect(result.status).toBe(201);
    expect(result.res.headers.get("cache-control")).toBe("no-store");
    const url = result.body.url as string;
    expect(url).toMatch(/^http:\/\/localhost:3000\/idp\/account\/reset#[A-Za-z0-9_-]{43}$/);
    const token = url.split("#")[1] ?? "";
    const [row] = await t.db
      .select()
      .from(accountLink)
      .where(eq(accountLink.tokenHash, hashToken(token)));
    expect(row).toMatchObject({
      userId: ids.drew,
      purpose: "password-reset",
      createdByPrincipalId: ids.fiona,
    });
    expect(Math.abs(new Date(result.body.expiresAt as string).getTime() - Date.now() - 600_000)).toBeLessThan(
      30_000,
    );
    expect(rows).toMatchObject([
      {
        command: "user password reset-link",
        result: "ok",
        detail: { purpose: "password-reset", linkId: row?.id },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(rows)).not.toContain("/account/");
  });

  it("refuses Idempotency-Key, a bad TTL, and an owner's link without system:admin", async () => {
    const keyed = await call(
      "POST",
      `/v1/idp/users/${ids.drew}/links`,
      as.fiona ?? null,
      { purpose: "password-reset" },
      {
        "idempotency-key": "k-link",
      },
    );
    expect(keyed.status).toBe(400);
    for (const ttlSeconds of [299, 259201, 1.5]) {
      expect(
        (
          await call("POST", `/v1/idp/users/${ids.drew}/links`, as.fiona ?? null, {
            purpose: "password-reset",
            ttlSeconds,
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await call("POST", `/v1/idp/users/${ids.drew}/links`, as.fiona ?? null, {
          purpose: "password-reset",
          resetPasskeys: true,
        })
      ).status,
    ).toBe(400);
    const owner = await call("POST", `/v1/idp/users/${ids.olive}/links`, as.fiona ?? null, {
      purpose: "password-reset",
    });
    expect(owner.status).toBe(403);
    expect(owner.body.requiredScope).toBe("olliefms:system:admin");
  });

  it("deletes the passkeys and signs out first with resetPasskeys", async () => {
    await t.db.insert(passkeyTable).values({
      userId: ids.drew ?? "",
      credentialID: randomBytes(16).toString("base64url"),
      publicKey: "AA==",
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
    });
    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/users/${ids.drew}/links`, as.fiona ?? null, {
        purpose: "passkey-enrol",
        resetPasskeys: true,
      }),
    );
    expect(result.status).toBe(201);
    expect(result.body.url).toMatch(/\/idp\/account\/enrol#/);
    expect(
      await t.db
        .select()
        .from(passkeyTable)
        .where(eq(passkeyTable.userId, ids.drew ?? "")),
    ).toEqual([]);
    expect(rows).toMatchObject([
      {
        command: "user passkey enrol-link",
        detail: { resetPasskeys: true, passkeysDeleted: 1, purpose: "passkey-enrol" },
      },
    ]);
    // The reset link issued before was ended with the sign-out.
    const purposes = (
      await t.db
        .select()
        .from(accountLink)
        .where(eq(accountLink.userId, ids.drew ?? ""))
    ).map((r) => r.purpose);
    expect(purposes).toEqual(["passkey-enrol"]);
  });
});

describe("Idempotency-Key", () => {
  it("replays a change without running it or auditing it again", async () => {
    const id = await make("ida", ["driver"]);
    const headers = { "idempotency-key": "k-roles" };
    const first = await call(
      "PUT",
      `/v1/idp/users/${id}/roles`,
      as.fiona ?? null,
      { roles: ["dispatcher"] },
      headers,
    );
    expect(first.status).toBe(200);
    const { result, rows } = await auditDuring(t, () =>
      call(
        "PUT",
        `/v1/idp/users/${id.toUpperCase()}/roles`,
        as.fiona ?? null,
        { roles: ["dispatcher"] },
        headers,
      ),
    );
    expect(result.status).toBe(200);
    expect(result.body).toEqual(first.body);
    expect(rows).toEqual([]);
  });
});

describe("an access token", () => {
  it("manages accounts as a session does", async () => {
    const kit = oauthKit(t);
    const client = await kit.client({ authMethod: "none", firstParty: true });
    const tokens = await kit.codeFlow({
      cookie: kit.idpCookie(await kit.issueSession(ids.olive ?? "")),
      clientId: client.clientId,
      scope:
        "olliefms:users:read olliefms:users:write olliefms:system:admin olliefms:trips:read:self olliefms:me:read",
    });
    const headers = { authorization: `Bearer ${tokens.access_token}` };
    expect((await call("GET", "/v1/idp/users", headers)).status).toBe(200);
    // It holds less than a driver's bundle, so it cannot create one.
    const res = await call("POST", "/v1/idp/users", headers, { username: "tok", roles: ["driver"] });
    expect(res.status).toBe(403);
    expect(res.body.type).toBe(`${TYPE}insufficient_scope`);
  });
});

describe("display names", () => {
  it("is what the account shows, not its username", async () => {
    const made = await call("POST", "/v1/idp/users", as.olive ?? null, {
      username: "bsmith",
      roles: ["driver"],
      displayName: "Bob Smith",
    });
    expect(made.status).toBe(201);
    const [row] = await t.db
      .select()
      .from(principalTable)
      .where(eq(principalTable.id, made.body.principalId as string));
    expect(row).toMatchObject({ displayName: "Bob Smith", username: "bsmith" });
  });

  it("refuse bidirectional controls and a zero-width space, and keep joiners", async () => {
    for (const [i, displayName] of ["Ann‮gro", "Ann⁧x", "Ann​x", "Ann؜x"].entries()) {
      const res = await call("POST", "/v1/idp/users", as.olive ?? null, {
        username: `bidi${i}`,
        roles: ["driver"],
        displayName,
      });
      expect(res.status, JSON.stringify(displayName)).toBe(400);
    }
    const joined = await call("POST", "/v1/idp/users", as.olive ?? null, {
      username: "joiner",
      roles: ["driver"],
      displayName: "Ra‍j‌u",
    });
    expect(joined.status).toBe(201);
    expect(joined.body.displayName).toBe("Ra‍j‌u");
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await make("pages", ["owner"]);
  const { headers } = await accessTokenFor(t, "pages");
  await expectPages(t.app, headers, "/v1/idp/users");
});
