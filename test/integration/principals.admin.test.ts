import { asc, eq } from "drizzle-orm";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { createDb } from "../../src/db/client.js";
import {
  adminAudit,
  deviceCredential,
  device as deviceTable,
  events,
  idempotencyKeys,
  principal as principalTable,
  session as sessionTable,
  truck as truckTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { OWNER_LOCK } from "../../src/idp/ownerProtection.js";
import { entitledScopes, type Role } from "../../src/idp/roles.js";
import { uuidv7 } from "../../src/ids.js";
import { LocalIssuer } from "../auth-matrix/localIssuer.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, removeAllUsers } from "../helpers/cli.js";
import { endPool } from "../helpers/db.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const HEARTBEAT_MS = 300;
const BASE = "http://localhost:3000";
const BUILTIN_URL = `${BASE}/idp`;
const OTHER = "https://other-idp.example.com";
const PROBLEM = "https://olliefms.org/problems/";
const FIELDS = [
  "createdAt",
  "displayName",
  "email",
  "emailVerified",
  "id",
  "issuer",
  "kind",
  "lastSeenAt",
  "name",
  "orphaned",
  "status",
  "subject",
  "username",
];

type App = ReturnType<typeof buildApp>;
type Headers_ = Record<string, string>;
type Shown = {
  id: string;
  kind: string;
  issuer: string | null;
  subject: string | null;
  status: string;
  displayName: string;
  username: string | null;
  name: string | null;
  email: string | null;
  emailVerified: boolean;
  orphaned: boolean;
  createdAt: string;
  lastSeenAt: string | null;
};
type Listed = { items: Shown[]; nextCursor: string | null };

let t: TestApp;
let local: LocalIssuer;
let ext: App;

function externalApp(): App {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: BASE,
    RP_ID: "localhost",
    OIDC_ISSUER: local.issuer,
    RATE_LIMIT: "off",
  });
  return buildApp({
    db: t.db,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    notificationBus: t.notificationBus,
    sseHeartbeatMs: HEARTBEAT_MS,
  });
}

beforeAll(async () => {
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
  local = await LocalIssuer.start(BASE);
  ext = externalApp();
});
afterAll(async () => {
  await local?.stop();
  await t?.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
  await t.db.delete(deviceCredential);
  await t.db.delete(deviceTable);
  await t.db.delete(truckTable);
  await t.db.delete(principalTable);
  await t.db.delete(idempotencyKeys);
});

let address = 0;
const _ip = () => from(`198.51.100.${(address++ % 250) + 1}`);
const get = async (path: string, headers: Headers_ = {}, app: App = t.app) => app.request(path, { headers });
const post = async (path: string, headers: Headers_ = {}, app: App = t.app) =>
  app.request(path, { method: "POST", headers });
const setStatusOf = (verb: "disable" | "enable", id: string, headers: Headers_, app: App = t.app) =>
  post(`/v1/principals/${id}/${verb}`, headers, app);
const disable = (id: string, headers: Headers_, app?: App) => setStatusOf("disable", id, headers, app);
const enable = (id: string, headers: Headers_, app?: App) => setStatusOf("enable", id, headers, app);
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function problemOf(res: Response, status: number, slug: string) {
  const body = (await res.json()) as Record<string, unknown>;
  expect({ status: res.status, type: body.type }).toEqual({ status, type: `${PROBLEM}${slug}` });
  return body;
}

async function person(
  username: string,
  roles: Role[],
  options: { email?: string; extraScopes?: Scope[] } = {},
) {
  const { id } = await createUser(t, { username, password: PASSWORD, roles, ...options });
  const { headers } = await accessTokenFor(t, username);
  return { id, username, headers: headers as Headers_ };
}
const owner = (username = "ops") => person(username, ["owner"], { email: `${username}@example.com` });
const manager = (username = "fleet") => person(username, ["fleet_manager"]);
const driver = (username = "bob") => person(username, ["driver"]);

// A session of the same user narrowed to the scopes: a second credential that
// holds less than the full session.
// Every scope a driver's account holds.
const DRIVER = entitledScopes(["driver"], []);

const narrowedTo = async (username: string, scopes: Scope[]) =>
  bearer((await accessTokenFor(t, username, scopes)).token);

// A truck device the caller enrols, unlocked.
async function device(headers: Headers_) {
  const { device: row, secret } = await enrol(t, headers);
  return { id: row.id, secret, headers: (await unlock(t.app, row.id, secret)).headers };
}

async function insertPrincipal(over: Partial<typeof principalTable.$inferInsert> & { subject: string }) {
  const [row] = await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer: OTHER, status: "active", displayName: over.subject, ...over })
    .returning();
  if (!row) throw new Error("no principal");
  return row;
}

const statusOf = async (id: string) =>
  (await t.db.select().from(principalTable).where(eq(principalTable.id, id)))[0]?.status;
const sessionsOf = async (userId: string) =>
  t.db.select().from(sessionTable).where(eq(sessionTable.userId, userId));
async function list(query: string, headers: Headers_, app?: App): Promise<Listed> {
  const res = await get(`/v1/principals${query}`, headers, app);
  expect(res.status, query).toBe(200);
  return (await res.json()) as Listed;
}

// Reads a stream until it ends. False when it is still open after the budget.
async function endsWithin(res: Response, budgetMs: number): Promise<boolean> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const deadline = Date.now() + budgetMs;
  try {
    while (Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), deadline - Date.now());
        }),
      ]);
      clearTimeout(timer);
      if (chunk === "timeout") return false;
      if (chunk.done) return true;
    }
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function token(subject: string, scopes: string[]) {
  local.now = Date.now();
  return bearer(
    await local.sign({ claims: { sub: subject, scope: scopes.map((s) => `olliefms:${s}`).join(" ") } }),
  );
}

// An external principal and a token for it.
async function externalCaller(subject: string, scopes: string[] = [SCOPE.usersRead, SCOPE.usersWrite]) {
  const row = await insertPrincipal({ subject, issuer: local.issuer });
  return { id: row.id, headers: await token(subject, scopes) };
}

// Until `count` transactions of this database wait for an advisory lock.
async function waitingForAdvisory(client: pg.PoolClient, count: number) {
  await vi.waitFor(
    async () => {
      const { rows } = await client.query(
        "select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted",
      );
      expect(rows[0].n).toBe(count);
    },
    { timeout: 20_000, interval: 50 },
  );
}

// Runs the steps while the owner lock is held, so each has passed its checks and
// waits for the lock before any of them changes anything.
async function behindOwnerLock<T>(steps: Array<() => Promise<T>>): Promise<T[]> {
  const client = await t.pool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1::bigint)", [OWNER_LOCK]);
    const running: Array<Promise<T>> = [];
    for (const [at, step] of steps.entries()) {
      running.push(step());
      await waitingForAdvisory(client, at + 1);
    }
    await client.query("commit");
    return await Promise.all(running);
  } finally {
    await client.query("rollback");
    client.release();
  }
}

const activeOwners = async () => {
  const users = await t.db.select().from(userTable);
  const principals = await t.db.select().from(principalTable);
  return users.filter(
    (u) =>
      u.roles.includes("owner") &&
      u.status === "active" &&
      principals.find((p) => p.id === u.id)?.status === "active",
  );
};

describe("reading principals", () => {
  it("presents exactly the listed fields, with no marker and no placeholder address", async () => {
    const ops = await owner();
    const bob = await driver();
    const orphan = await insertPrincipal({
      subject: "ext-1",
      displayName: "ghost@local.invalid",
      name: "ghost@local.invalid",
      username: "ghost@x.invalid",
      email: "ghost@local.invalid",
      emailVerified: true,
      lastSeenAt: new Date("2026-01-02T03:04:05.000Z"),
    });
    const unlinkedId = uuidv7();
    await insertPrincipal({ id: unlinkedId, subject: unlinkedId, issuer: "unlinked" });
    const truck = await insertPrincipal({ subject: "truck-7", issuer: "device", kind: "device" });

    const res = await get("/v1/principals", ops.headers);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toMatch(/"builtin"|"unlinked"|"issuer":"device"/);
    expect(text).not.toMatch(/\.invalid/);
    const { items, nextCursor } = JSON.parse(text) as Listed;
    expect(nextCursor).toBeNull();
    expect(items).toHaveLength(5);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(FIELDS);
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get(ops.id)).toEqual({
      id: ops.id,
      kind: "user",
      issuer: BUILTIN_URL,
      subject: ops.id,
      status: "active",
      displayName: "ops",
      username: "ops",
      name: "ops",
      email: "ops@example.com",
      emailVerified: false,
      orphaned: false,
      createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      // Its own request, just now.
      lastSeenAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
    });
    expect(byId.get(bob.id)).toMatchObject({ email: null, emailVerified: false, lastSeenAt: null });
    expect(byId.get(orphan.id)).toMatchObject({
      issuer: OTHER,
      subject: "ext-1",
      email: null,
      emailVerified: false,
      orphaned: true,
      lastSeenAt: "2026-01-02T03:04:05.000Z",
    });
    expect(byId.get(unlinkedId)).toMatchObject({ issuer: null, subject: null, orphaned: true });
    expect(byId.get(truck.id)).toMatchObject({
      kind: "device",
      issuer: null,
      subject: "truck-7",
      orphaned: false,
    });
  });

  it("reads one principal, by its id in either case", async () => {
    const ops = await owner();
    const { items } = await list("", ops.headers);
    for (const id of [ops.id, ops.id.toUpperCase()]) {
      const res = await get(`/v1/principals/${id}`, ops.headers);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(items[0]);
    }
  });

  it.each([
    ["an unknown id", "0190a000-0000-7000-8000-000000000000"],
    ["a malformed id", "not-an-id"],
    ["a number", "42"],
    ["a NUL byte", "%00"],
    ["an id with a suffix", "0190a000-0000-7000-8000-000000000000x"],
    ["a marker", "builtin"],
  ])("answers 404 for %s", async (_name, id) => {
    const ops = await owner();
    for (const res of [
      await get(`/v1/principals/${id}`, ops.headers),
      await disable(id, ops.headers),
      await enable(id, ops.headers),
    ]) {
      await problemOf(res, 404, "not-found");
    }
  });

  it("pages by id with a cursor", async () => {
    const ops = await owner();
    for (let at = 0; at < 4; at++) await insertPrincipal({ subject: `p-${at}` });
    const seen: string[] = [];
    let query = "?limit=2";
    const sizes: number[] = [];
    for (;;) {
      const { items, nextCursor } = await list(query, ops.headers);
      sizes.push(items.length);
      seen.push(...items.map((item) => item.id));
      if (nextCursor === null) break;
      query = `?limit=2&cursor=${nextCursor}`;
    }
    expect(sizes).toEqual([2, 2, 1]);
    const all = (await t.db.select().from(principalTable).orderBy(asc(principalTable.id))).map((r) => r.id);
    expect(seen).toEqual(all);
    // A filter holds across pages.
    const first = await list("?limit=3&orphaned=true", ops.headers);
    const rest = await list(`?limit=3&orphaned=true&cursor=${first.nextCursor}`, ops.headers);
    expect([...first.items, ...rest.items].map((item) => item.subject).sort()).toEqual([
      "p-0",
      "p-1",
      "p-2",
      "p-3",
    ]);
    expect(rest.nextCursor).toBeNull();
  });

  it.each([
    ["cursor=!!!", "invalid-cursor"],
    [`cursor=${Buffer.from('{"id":"x"}').toString("base64url")}`, "invalid-cursor"],
    [`cursor=${Buffer.from('{"id":7}').toString("base64url")}`, "invalid-cursor"],
    [`cursor=${Buffer.from("null").toString("base64url")}`, "invalid-cursor"],
    ["limit=0", "validation"],
    ["limit=201", "validation"],
    ["status=gone", "validation"],
    ["kind=truck", "validation"],
    ["orphaned=yes", "validation"],
    ["issuer=%00", "validation"],
  ])("refuses ?%s with 400", async (query, slug) => {
    const ops = await owner();
    await problemOf(await get(`/v1/principals?${query}`, ops.headers), 400, slug);
  });

  it("filters by status, kind, orphaned and issuer", async () => {
    const ops = await owner();
    await insertPrincipal({ subject: "svc", kind: "service", issuer: local.issuer });
    await insertPrincipal({ subject: "off", status: "disabled" });
    await insertPrincipal({ subject: "truck", kind: "device", issuer: "device" });
    const unlinkedId = uuidv7();
    await insertPrincipal({ id: unlinkedId, subject: unlinkedId, issuer: "unlinked" });
    const names = async (query: string) =>
      (await list(query, ops.headers)).items.map((item) => item.username ?? item.displayName).sort();
    expect(await names("?status=disabled")).toEqual(["off"]);
    expect(await names("?status=active")).toEqual([unlinkedId, "ops", "svc", "truck"].sort());
    expect(await names("?kind=service")).toEqual(["svc"]);
    expect(await names("?kind=device")).toEqual(["truck"]);
    expect(await names("?kind=user")).toEqual([unlinkedId, "off", "ops"].sort());
    expect(await names("?orphaned=true")).toEqual([unlinkedId, "off", "svc"].sort());
    expect(await names("?orphaned=false")).toEqual(["ops", "truck"]);
    expect(await names(`?issuer=${encodeURIComponent(OTHER)}`)).toEqual(["off"]);
    expect(await names(`?issuer=${encodeURIComponent(local.issuer)}`)).toEqual(["svc"]);
    expect(await names(`?issuer=${encodeURIComponent(BUILTIN_URL)}`)).toEqual(["ops"]);
    expect(await names(`?issuer=${encodeURIComponent(`${OTHER}/`)}`)).toEqual([]);
    for (const marker of ["builtin", "device", "unlinked", ""]) {
      expect(await names(`?issuer=${marker}`), marker).toEqual([]);
    }
    expect(await names(`?status=disabled&issuer=${encodeURIComponent(BUILTIN_URL)}`)).toEqual([]);
  });

  it("needs users:read to read and users:write to change", async () => {
    const ops = await owner();
    const bob = await driver();
    await problemOf(await get("/v1/principals"), 401, "unauthenticated");
    await problemOf(await disable(ops.id, {}), 401, "unauthenticated");
    for (const res of [
      await get("/v1/principals", bob.headers),
      await get(`/v1/principals/${bob.id}`, bob.headers),
    ]) {
      const body = await problemOf(res, 403, "insufficient_scope");
      expect(body.requiredScope).toBe("olliefms:users:read");
    }
    const readOnly = await narrowedTo("ops", [SCOPE.usersRead]);
    expect((await get("/v1/principals", readOnly)).status).toBe(200);
    for (const verb of ["disable", "enable"] as const) {
      const res = await setStatusOf(verb, bob.id, readOnly);
      expect(res.headers.get("www-authenticate")).toBe(
        'Bearer error="insufficient_scope", scope="olliefms:users:write", ' +
          'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
      );
      await problemOf(res, 403, "insufficient_scope");
    }
    expect(await statusOf(bob.id)).toBe("active");
  });
});

describe("disabling and enabling in built-in mode", () => {
  // Enabling the principal alone would bring back the user's unexpired access
  // tokens, which the resource server judges by the principal's status.
  it("refuses to enable a built-in principal whose user is disabled (HTTP 409, CLI exit 4)", async () => {
    const ops = await owner();
    const fleet = await manager();
    expect((await cli(t, ["user", "disable", "fleet"])).code).toBe(0);
    await problemOf(await get("/v1/me", fleet.headers), 403, "principal_disabled");
    const res = await enable(fleet.id, ops.headers);
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("user enable");
    const viaCli = await cli(t, ["principal", "enable", fleet.id, "--json"]);
    expect(viaCli.code).toBe(4);
    expect(viaCli.stdout + viaCli.stderr).toContain('"reason":"user-disabled"');
    expect(await statusOf(fleet.id)).toBe("disabled");
    await problemOf(await get("/v1/me", fleet.headers), 403, "principal_disabled");
    // `user enable` still re-enables both.
    expect((await cli(t, ["user", "enable", "fleet"])).code).toBe(0);
    expect(await statusOf(fleet.id)).toBe("active");
    const [user] = await t.db.select().from(userTable).where(eq(userTable.id, fleet.id));
    expect(user?.status).toBe("active");
  });

  it("signs a built-in account out and returns the presented principal", async () => {
    const ops = await owner();
    const fleet = await manager();
    const phone = await device(fleet.headers);
    const narrowed = await narrowedTo("fleet", [SCOPE.meRead]);
    for (const headers of [fleet.headers, phone.headers, narrowed]) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
    const sessions = (await sessionsOf(fleet.id)).length;

    const { result: res, rows } = await auditDuring(t, () => disable(fleet.id, ops.headers));
    expect(res.status).toBe(200);
    const body = (await res.json()) as Shown;
    expect(Object.keys(body).sort()).toEqual(FIELDS);
    expect(body).toMatchObject({ id: fleet.id, status: "disabled", issuer: BUILTIN_URL });
    // An access token outlives the sign-out; its principal is refused.
    for (const headers of [fleet.headers, narrowed]) {
      await problemOf(await get("/v1/me", headers), 403, "principal_disabled");
    }
    expect(await sessionsOf(fleet.id)).toEqual([]);
    // A device belongs to its truck, not to whoever enrolled it.
    expect((await get("/v1/me", phone.headers)).status).toBe(200);
    const [user] = await t.db.select().from(userTable).where(eq(userTable.id, fleet.id));
    expect(user?.status).toBe("active");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command: "principal disable",
      target: fleet.id,
      osUser: "(api)",
      actorPrincipalId: ops.id,
      actorClientId: expect.any(String),
      result: "ok",
    });
    expect(rows[0]?.detail).toEqual({
      principalId: fleet.id,
      credentialKind: "token",
      previousStatus: "active",
      revoked: { sessions, refreshTokens: 0, consents: 0 },
    });

    const back = await enable(fleet.id, ops.headers);
    expect(back.status).toBe(200);
    expect(await back.json()).toMatchObject({ id: fleet.id, status: "active" });
    // The sign-out ended the session and refresh; an access token already
    // issued works again until it expires (the accepted gap).
    for (const headers of [fleet.headers, narrowed]) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
  });

  it("ends the principal's open stream within a heartbeat", async () => {
    const ops = await owner();
    const fleet = await manager();
    const narrowed = await narrowedTo("fleet", [SCOPE.eventsRead]);
    const streams = [await get("/v1/events/stream", fleet.headers), await get("/v1/events/stream", narrowed)];
    for (const stream of streams) expect(stream.status).toBe(200);
    const mine = await get("/v1/events/stream", ops.headers);
    expect((await disable(fleet.id, ops.headers)).status).toBe(200);
    for (const stream of streams) expect(await endsWithin(stream, HEARTBEAT_MS * 10)).toBe(true);
    expect(await endsWithin(mine, HEARTBEAT_MS * 3)).toBe(false);
  });

  it("leaves no session after a disable then enable, whatever arrived between", async () => {
    const ops = await owner();
    const fleet = await manager();
    expect((await disable(fleet.id, ops.headers)).status).toBe(200);
    // As a request already past its checks would leave it.
    const late = await oauthKit(t).issueSession(fleet.id);
    const { result: res, rows } = await auditDuring(t, () => enable(fleet.id, ops.headers));
    expect(res.status).toBe(200);
    expect(await sessionsOf(fleet.id)).toEqual([]);
    expect((await get("/v1/me", bearer(late))).status).toBe(401);
    expect(rows[0]?.detail).toMatchObject({ previousStatus: "disabled", revoked: { sessions: 1 } });
  });

  it("is idempotent: a call that changes nothing is 200, and enabling an active one revokes nothing", async () => {
    const ops = await owner();
    const bob = await driver();
    const { result, rows } = await auditDuring(t, async () => [
      await enable(bob.id, ops.headers),
      await disable(bob.id, ops.headers),
      await disable(bob.id, ops.headers),
    ]);
    expect(result.map((r) => r.status)).toEqual([200, 200, 200]);
    const bodies = await Promise.all(result.map((r) => r.json() as Promise<Shown>));
    expect(bodies.map((b) => b.status)).toEqual(["active", "disabled", "disabled"]);
    expect(bodies[2]).toEqual(bodies[1]);
    expect(rows.map((r) => r.detail)).toMatchObject([
      { previousStatus: "active", revoked: { sessions: 0 } },
      { previousStatus: "active", revoked: { sessions: 1 } },
      { previousStatus: "disabled", revoked: { sessions: 0 } },
    ]);
    expect((await get("/v1/me", ops.headers)).status).toBe(200);
  });

  it("enables an active account without signing it out", async () => {
    const ops = await owner();
    const bob = await driver();
    expect((await enable(bob.id, ops.headers)).status).toBe(200);
    expect((await get("/v1/me", bob.headers)).status).toBe(200);
  });

  it("changes a principal that has no account behind it", async () => {
    const ops = await owner();
    const orphan = await insertPrincipal({ subject: "ext" });
    const dangling = uuidv7();
    await insertPrincipal({ id: dangling, subject: "not-a-user-id", issuer: "builtin" });
    for (const id of [orphan.id, dangling]) {
      expect((await disable(id, ops.headers)).status).toBe(200);
      expect(await statusOf(id)).toBe("disabled");
      expect((await enable(id, ops.headers)).status).toBe(200);
      expect(await statusOf(id)).toBe("active");
    }
  });

  it("lets a session narrowed to users:write do it, recorded as its principal", async () => {
    await owner();
    const fleet = await manager();
    const bob = await driver();
    // users:write, and every scope of the account it changes (the dominance rule).
    const writer = await narrowedTo("fleet", [SCOPE.usersWrite, ...DRIVER]);
    const { result, rows } = await auditDuring(t, () => disable(bob.id, writer));
    expect(result.status).toBe(200);
    expect(rows).toMatchObject([{ actorPrincipalId: fleet.id, result: "ok" }]);
    // Its own principal, whatever the credential or the spelling of the id.
    for (const id of [fleet.id, fleet.id.toUpperCase()]) {
      await problemOf(await disable(id, writer), 409, "cannot_disable_self");
    }
    expect(await statusOf(fleet.id)).toBe("active");
  });

  it("refuses to disable the caller's own principal, and enabling it changes nothing", async () => {
    const ops = await owner();
    const { result, rows } = await auditDuring(t, () => disable(ops.id, ops.headers));
    await problemOf(result, 409, "cannot_disable_self");
    expect(await statusOf(ops.id)).toBe("active");
    expect(await sessionsOf(ops.id)).toHaveLength(1);
    expect(rows).toMatchObject([
      {
        command: "principal disable",
        target: ops.id,
        actorPrincipalId: ops.id,
        result: "refused",
        detail: { previousStatus: "active", refusal: "cannot_disable_self" },
      },
    ]);
    expect((await enable(ops.id, ops.headers)).status).toBe(200);
  });

  it("disables a device's principal, deleting its bearers, and enables it again", async () => {
    const ops = await owner();
    const phone = await device(ops.headers);
    const { result, rows } = await auditDuring(t, () => disable(phone.id, ops.headers));
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      id: phone.id,
      kind: "device",
      issuer: null,
      status: "disabled",
    });
    expect(rows[0]?.detail).toMatchObject({ previousStatus: "active", revoked: { deviceCredentials: 1 } });
    await problemOf(await get("/v1/me", phone.headers), 401, "invalid_token");
    expect((await enable(phone.id, ops.headers)).status).toBe(200);
    await problemOf(await get("/v1/me", phone.headers), 401, "invalid_token");
  });

  it("refuses to enable the principal of a revoked device, or of a principal with no device", async () => {
    const ops = await owner();
    const phone = await device(ops.headers);
    expect((await post(`/v1/devices/${phone.id}/revoke`, ops.headers)).status).toBe(200);
    const bare = await insertPrincipal({
      subject: "truck",
      issuer: "device",
      kind: "device",
      status: "disabled",
    });
    for (const id of [phone.id, bare.id]) {
      const { result, rows } = await auditDuring(t, () => enable(id, ops.headers));
      await problemOf(result, 409, "device-revoked");
      expect(await statusOf(id)).toBe("disabled");
      expect(rows).toMatchObject([
        { target: id, result: "refused", detail: { previousStatus: "disabled", refusal: "device-revoked" } },
      ]);
    }
  });
});

describe("owners in built-in mode", () => {
  const refusedForScope = async (res: Response) => {
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="olliefms:system:admin", ' +
        'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
    );
    const body = await problemOf(res, 403, "insufficient_scope");
    expect(body.requiredScope).toBe("olliefms:system:admin");
  };

  it("needs system:admin to disable or enable an owner, active or not", async () => {
    const ops = await owner("ops");
    const second = await owner("second");
    const fleet = await manager();
    const narrowed = bearer((await accessTokenFor(t, "ops", [SCOPE.usersRead, SCOPE.usersWrite])).token);
    for (const headers of [fleet.headers, narrowed]) {
      const { result, rows } = await auditDuring(t, () => disable(second.id, headers));
      await refusedForScope(result);
      expect(rows).toMatchObject([
        { result: "refused", detail: { previousStatus: "active", refusal: "insufficient_scope" } },
      ]);
      await refusedForScope(await enable(second.id, headers));
    }
    expect(await statusOf(second.id)).toBe("active");
    expect(await sessionsOf(second.id)).toHaveLength(1);

    expect((await disable(second.id, ops.headers)).status).toBe(200);
    await refusedForScope(await enable(second.id, fleet.headers));
    expect(await statusOf(second.id)).toBe("disabled");
    // A user that is not active is still an owner.
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, second.id));
    await refusedForScope(await enable(second.id, fleet.headers));
    // Its principal alone is not enabled while the user is disabled.
    expect((await enable(second.id, ops.headers)).status).toBe(409);
  });

  it("reads the target's roles from the database, never from the caller's credential", async () => {
    await owner("ops");
    const fleet = await manager();
    const bob = await driver();
    await t.db
      .update(userTable)
      .set({ roles: ["owner"] })
      .where(eq(userTable.id, bob.id));
    await refusedForScope(await disable(bob.id, fleet.headers));
    await t.db
      .update(userTable)
      .set({ roles: ["driver"] })
      .where(eq(userTable.id, bob.id));
    expect((await disable(bob.id, fleet.headers)).status).toBe(200);
  });

  // system:admin without the owner role: only a change made in the database
  // gives it, and it is the way to reach the last owner who is not the caller.
  const administrator = () =>
    person("root", ["fleet_manager"], {
      extraScopes: [SCOPE.systemAdmin, SCOPE.companyExport, SCOPE.companyImport],
    });

  it("refuses to disable the last active owner, pointing to the CLI", async () => {
    const ops = await owner("ops");
    const second = await owner("second");
    const root = await administrator();
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, second.id));
    const { result, rows } = await auditDuring(t, () => disable(ops.id, root.headers));
    const body = await problemOf(result, 409, "last_owner");
    expect(body.detail).toContain("olliefms user role add");
    expect(await statusOf(ops.id)).toBe("active");
    expect(await sessionsOf(ops.id)).toHaveLength(1);
    expect(rows).toMatchObject([
      { result: "refused", detail: { previousStatus: "active", refusal: "last_owner" } },
    ]);
    // The inactive one takes nothing away.
    expect((await disable(second.id, root.headers)).status).toBe(200);
  });

  it.each([["read committed"], ["repeatable read"]])(
    "leaves one owner when the last two disable each other at once (%s database default)",
    async (isolation) => {
      const one = await owner("one");
      const two = await owner("two");
      // A pool of its own: its connections take the default named here.
      const { db, pool } = createDb(t.url, {
        options: `-c default_transaction_isolation=${isolation.replace(" ", "\\ ")}`,
      });
      const app = buildApp({
        db,
        builtin: createBuiltinAccounts({ db, config: t.config }),
        config: t.config,
        version: "test",
        driverProfileIdFor: async () => null,
        eventBus: t.eventBus,
        notificationBus: t.notificationBus,
      });
      try {
        const { result, rows } = await auditDuring(t, () =>
          behindOwnerLock([() => disable(two.id, one.headers, app), () => disable(one.id, two.headers, app)]),
        );
        // The second to run acts for an account the first has just disabled:
        // its caller's authority is judged first, in its own transaction.
        expect(result.map((r) => r.status).sort()).toEqual([200, 403]);
        const refusal = result.find((r) => r.status === 403);
        if (!refusal) throw new Error("no refusal");
        await problemOf(refusal, 403, "principal_disabled");
        expect(await activeOwners()).toHaveLength(1);
        expect(rows.map((r) => r.result).sort()).toEqual(["ok", "refused"]);
      } finally {
        await endPool(pool);
      }
    },
  );

  it.each([
    ["principal disable", (id: string) => ["principal", "disable", id]],
    ["user disable", (id: string) => ["user", "disable", id]],
  ])("leaves one owner when the CLI's %s runs at the same time", async (_name, argv) => {
    const one = await owner("one");
    const two = await owner("two");
    for (const cliFirst of [true, false]) {
      const api = async () => (await disable(two.id, one.headers)).status;
      const command = async () => (await cli(t, argv(one.id))).code;
      const results = await behindOwnerLock(cliFirst ? [command, api] : [api, command]);
      // One is done. The other is refused: the API's caller, once the CLI has
      // disabled it, for being disabled; the CLI, for the last owner.
      expect(results).toEqual(cliFirst ? [0, 403] : [200, 4]);
      expect(await activeOwners()).toHaveLength(1);
      for (const id of [one.id, two.id]) expect((await cli(t, ["user", "enable", id])).code).toBe(0);
      one.headers = (await accessTokenFor(t, "one")).headers;
    }
  });
});

describe("Idempotency-Key", () => {
  it("replays the first answer without running again or writing a second audit row", async () => {
    const ops = await owner();
    const bob = await driver();
    const headers = { ...ops.headers, "idempotency-key": "k-1" };
    const { result, rows } = await auditDuring(t, async () => {
      const first = await disable(bob.id, headers);
      await enable(bob.id, ops.headers);
      return [first, await disable(bob.id, headers)];
    });
    const [first, replay] = await Promise.all(
      result.map(async (r) => ({ status: r.status, body: await r.json() })),
    );
    expect(replay).toEqual(first);
    expect(replay).toMatchObject({ status: 200, body: { status: "disabled" } });
    expect(await statusOf(bob.id)).toBe("active");
    expect(rows.map((r) => r.command)).toEqual(["principal disable", "principal enable"]);
  });

  it("records one refusal for a key reused on another request", async () => {
    const ops = await owner();
    const bob = await driver();
    const headers = { ...ops.headers, "idempotency-key": "k-2" };
    expect((await disable(bob.id, headers)).status).toBe(200);
    const { result, rows } = await auditDuring(t, () => enable(bob.id, headers));
    await problemOf(result, 422, "idempotency-mismatch");
    expect(await statusOf(bob.id)).toBe("disabled");
    expect(rows).toMatchObject([
      {
        command: "principal enable",
        target: bob.id,
        result: "refused",
        detail: { refusal: "idempotency-mismatch" },
      },
    ]);
  });

  it.each([
    ["upper case first", (id: string) => [id.toUpperCase(), id]],
    ["lower case first", (id: string) => [id, id.toUpperCase()]],
  ])("replays a retry that spells the id in another case, %s", async (_name, spellings) => {
    const ops = await owner();
    const bob = await driver();
    const headers = { ...ops.headers, "idempotency-key": "k-case" };
    const [one = "", other = ""] = spellings(bob.id);
    expect(one).not.toBe(other);
    const { result, rows } = await auditDuring(t, async () => {
      const first = await disable(one, headers);
      await enable(bob.id, ops.headers);
      return [first, await disable(other, headers)];
    });
    const [first, replay] = await Promise.all(
      result.map(async (r) => ({ status: r.status, body: await r.json() })),
    );
    expect(first).toMatchObject({ status: 200, body: { status: "disabled" } });
    expect(replay).toEqual(first);
    expect(await statusOf(bob.id)).toBe("active");
    expect(rows.map((r) => r.command)).toEqual(["principal disable", "principal enable"]);
  });

  it("does not keep a refused call's key", async () => {
    const ops = await owner();
    const second = await owner("second");
    const fleet = await manager();
    const headers = { ...fleet.headers, "idempotency-key": "k-3" };
    expect((await disable(second.id, headers)).status).toBe(403);
    expect(await t.db.select().from(idempotencyKeys)).toEqual([]);
    expect((await disable(second.id, { ...ops.headers, "idempotency-key": "k-3" })).status).toBe(200);
  });
});

describe("audit", () => {
  it("writes one row for each call, refusals included, and no event", async () => {
    const ops = await owner();
    const unknown = uuidv7();
    const { rows } = await auditDuring(t, async () => {
      await disable(unknown, ops.headers);
      await enable("someone@example.com", ops.headers);
    });
    expect(rows).toMatchObject([
      {
        command: "principal disable",
        target: unknown,
        osUser: "(api)",
        actorPrincipalId: ops.id,
        result: "refused",
        detail: { principalId: unknown, refusal: "not-found" },
      },
      { command: "principal enable", target: null, result: "refused", detail: { refusal: "not-found" } },
    ]);
    expect(rows[1]?.detail).toEqual({ credentialKind: "token", refusal: "not-found" });
    expect(await t.db.select().from(events)).toEqual([]);
  });

  it("records the kind of credential that acted", async () => {
    const ops = await owner();
    const bob = await driver();
    const writer = await narrowedTo("ops", [SCOPE.usersWrite, ...DRIVER]);
    const admin = await externalCaller("admin");
    const { rows } = await auditDuring(t, async () => {
      expect((await disable(bob.id, ops.headers)).status).toBe(200);
      expect((await enable(bob.id, writer)).status).toBe(200);
      expect((await disable(ops.id, writer)).status).toBe(409);
      expect((await disable(bob.id, admin.headers, ext)).status).toBe(200);
    });
    const revoked = expect.any(Object);
    expect(rows.map((r) => r.detail)).toEqual([
      { principalId: bob.id, credentialKind: "token", previousStatus: "active", revoked },
      { principalId: bob.id, credentialKind: "token", previousStatus: "disabled", revoked },
      {
        principalId: ops.id,
        credentialKind: "token",
        previousStatus: "active",
        refusal: "cannot_disable_self",
      },
      { principalId: bob.id, credentialKind: "token", previousStatus: "active", revoked },
    ]);
    // Neither the credential presented nor an address.
    const written = JSON.stringify(rows);
    for (const secret of [writer.authorization, ops.headers.authorization, admin.headers.authorization]) {
      expect(written).not.toContain(secret?.slice("Bearer ".length));
    }
    expect(written).not.toContain("@");
  });

  it("writes none for a read, or for a caller refused before the operation", async () => {
    const ops = await owner();
    const bob = await driver();
    const { rows } = await auditDuring(t, async () => {
      await get("/v1/principals", ops.headers);
      await get(`/v1/principals/${bob.id}`, ops.headers);
      await disable(ops.id, bob.headers);
      await disable(ops.id, {});
    });
    expect(rows).toEqual([]);
  });

  it("records the CLI's rows with no actor principal, and stays append-only", async () => {
    await owner();
    const bob = await driver();
    const { rows } = await auditDuring(t, () => cli(t, ["principal", "disable", bob.id]));
    expect(rows).toMatchObject([{ actorPrincipalId: null }]);
    await expect(t.pool.query("update admin_audit set actor_principal_id = null")).rejects.toThrow(
      "admin_audit is append-only",
    );
  });

  const failing = async (name: string, event: string, run: () => Promise<void>) => {
    await t.pool.query(`
      create function ${name}() returns trigger language plpgsql as $$
      begin raise exception 'forced failure'; end $$;
      create trigger ${name} ${event} for each row execute function ${name}();
    `);
    try {
      await run();
    } finally {
      await t.pool.query(`drop function ${name}() cascade`);
    }
  };

  it.each([
    ["the audit row", "before insert on admin_audit"],
    ["the revocation", 'before delete on "session"'],
    ["the status write", "before update on principal"],
  ])("changes nothing when %s fails", async (_name, event) => {
    const ops = await owner();
    const fleet = await manager();
    const sessions = await sessionsOf(fleet.id);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { rows } = await auditDuring(t, () =>
        failing("force_failure", event, async () => {
          const res = await disable(fleet.id, { ...ops.headers, "idempotency-key": "k-4" });
          expect(res.status).toBe(500);
        }),
      );
      expect(rows).toEqual([]);
    } finally {
      errors.mockRestore();
    }
    expect(await statusOf(fleet.id)).toBe("active");
    expect(await sessionsOf(fleet.id)).toHaveLength(sessions.length);
    expect(await t.db.select().from(idempotencyKeys)).toEqual([]);
    expect(await t.db.select().from(adminAudit).where(eq(adminAudit.target, fleet.id))).toEqual([]);
  });
});

describe("external mode", () => {
  it("refuses a disabled caller's next request and ends its stream", async () => {
    const admin = await externalCaller("admin");
    const carol = await externalCaller("carol", [SCOPE.eventsRead]);
    expect((await get("/v1/me", carol.headers, ext)).status).toBe(200);
    const stream = await get("/v1/events/stream", carol.headers, ext);
    expect(stream.status).toBe(200);
    const res = await disable(carol.id, admin.headers, ext);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      issuer: local.issuer,
      subject: "carol",
      status: "disabled",
      orphaned: false,
    });
    await problemOf(await get("/v1/me", carol.headers, ext), 403, "principal_disabled");
    expect(await endsWithin(stream, HEARTBEAT_MS * 10)).toBe(true);
    expect((await enable(carol.id, admin.headers, ext)).status).toBe(200);
    expect((await get("/v1/me", carol.headers, ext)).status).toBe(200);
  });

  it("has no owner guard, shows no built-in issuer, and signs a built-in account out", async () => {
    const ops = await owner();
    const admin = await externalCaller("admin");
    const { items } = await list(`?orphaned=true`, admin.headers, ext);
    expect(items).toMatchObject([{ id: ops.id, issuer: null, subject: ops.id, orphaned: true }]);
    for (const issuer of [BUILTIN_URL, "builtin"]) {
      const found = await list(`?issuer=${encodeURIComponent(issuer)}`, admin.headers, ext);
      expect(found.items).toEqual([]);
    }
    const res = await disable(ops.id, admin.headers, ext);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "disabled", issuer: null });
    expect(await sessionsOf(ops.id)).toEqual([]);
    await oauthKit(t).issueSession(ops.id);
    expect((await enable(ops.id, admin.headers, ext)).status).toBe(200);
    expect(await sessionsOf(ops.id)).toEqual([]);
  });

  it("changes nothing when the principal is relinked while the call waits for its locks", async () => {
    const ops = await owner();
    const admin = await externalCaller("admin");
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query('select 1 from "user" where id = $1 for update', [ops.id]);
      const { result, rows } = await auditDuring(t, async () => {
        const running = disable(ops.id, admin.headers, ext);
        await vi.waitFor(async () => {
          const waiting = await client.query("select count(*)::int as n from pg_locks where not granted");
          expect(waiting.rows[0].n).toBe(1);
        });
        // As provisioning does when it links an account to the provider.
        await client.query("update principal set issuer = $1, subject = 'linked' where id = $2", [
          local.issuer,
          ops.id,
        ]);
        await client.query("commit");
        return running;
      });
      await problemOf(result, 409, "conflict");
      expect(rows).toMatchObject([{ target: ops.id, result: "refused", detail: { refusal: "conflict" } }]);
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(await statusOf(ops.id)).toBe("active");
    expect(await sessionsOf(ops.id)).toHaveLength(1);
  });

  it("refuses self, and a caller without the scope", async () => {
    const admin = await externalCaller("admin");
    const reader = await externalCaller("reader", [SCOPE.usersRead]);
    const { result, rows } = await auditDuring(t, () => disable(admin.id, admin.headers, ext));
    await problemOf(result, 409, "cannot_disable_self");
    expect(rows).toMatchObject([{ actorPrincipalId: admin.id, result: "refused" }]);
    const refused = await disable(admin.id, reader.headers, ext);
    expect(refused.headers.get("www-authenticate")).toContain('scope="olliefms:users:write"');
    await problemOf(refused, 403, "insufficient_scope");
  });
});

describe("CLI principal disable and enable", () => {
  it("revokes a built-in account's sessions, and records the counts", async () => {
    await owner();
    const fleet = await manager();
    const sessions = (await sessionsOf(fleet.id)).length;
    const { result, rows } = await auditDuring(t, () => cli(t, ["principal", "disable", fleet.id, "--json"]));
    expect(result.code).toBe(0);
    const revoked = { sessions };
    expect(result.json()).toMatchObject({ revoked });
    expect(rows).toMatchObject([{ detail: { previousStatus: "active", revoked } }]);
    expect(await sessionsOf(fleet.id)).toEqual([]);

    await oauthKit(t).issueSession(fleet.id);
    const back = await auditDuring(t, () => cli(t, ["principal", "enable", fleet.id]));
    expect(back.result.code).toBe(0);
    expect(back.result.stdout).toContain("sessions removed: 1");
    expect(back.rows).toMatchObject([{ detail: { previousStatus: "disabled", revoked: { sessions: 1 } } }]);
    expect(await sessionsOf(fleet.id)).toEqual([]);

    await oauthKit(t).issueSession(fleet.id);
    expect((await cli(t, ["principal", "enable", fleet.id])).code).toBe(0);
    expect(await sessionsOf(fleet.id)).toHaveLength(1);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  const { headers } = await owner();
  await driver();
  await manager();
  await expectPages(t.app, headers, "/v1/principals");
});
