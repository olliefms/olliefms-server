import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type AppDeps, buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { BUILTIN_ISSUER } from "../../src/core/auth/directory.js";
import { BOOTSTRAP_LOCK } from "../../src/core/auth/provisioning.js";
import { RemoteUserinfo } from "../../src/core/auth/userinfo.js";
import { adminAudit, events, principal as principalTable } from "../../src/db/schema/index.js";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { removeAllUsers } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { LocalIssuer } from "./localIssuer.js";

const RESOURCE = "http://localhost:3000";
const PASSWORD = "correct horse battery";
const OLD_ISSUER = "https://old-idp.example.com";
const PROBLEM = "https://olliefms.org/problems/";
const REFUSED_DETAIL =
  "No principal is registered for this identity, and the identity provider refused to describe the user " +
  "with this token";

let t: TestApp;
let local: LocalIssuer;

// better-auth must never be consulted in external mode: any use throws.
const untouchable = new Proxy(
  {},
  {
    get(_target, name) {
      throw new Error(`better-auth was consulted: ${String(name)}`);
    },
  },
) as AppDeps["auth"];

type App = ReturnType<typeof buildApp>;

function appWith(env: Record<string, string>, options: Partial<Pick<AppDeps, "userinfo">> = {}): App {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: RESOURCE,
    RP_ID: "localhost",
    RP_ORIGIN: RESOURCE,
    OIDC_ISSUER: local.issuer,
    ...env,
  });
  return buildApp({
    db: t.db,
    auth: untouchable,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    issueSession: async () => {
      throw new Error("a session was issued in external mode");
    },
    eventBus: t.eventBus,
    ...options,
  });
}

const off = () => appWith({});
const create = (extra: Record<string, string> = {}) => appWith({ OIDC_PROVISIONING: "create", ...extra });
const link = (extra: Record<string, string> = {}, options: Partial<Pick<AppDeps, "userinfo">> = {}) =>
  appWith({ OIDC_PROVISIONING: "link-verified-email", ...extra }, options);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const me = (app: App, token: string) => app.request("/v1/me", { headers: bearer(token) });

async function sign(sub: string, claims: Record<string, unknown> = {}) {
  local.now = Date.now();
  return local.sign({ claims: { sub, ...claims } });
}

async function insertPrincipal(over: Partial<typeof principalTable.$inferInsert> & { subject: string }) {
  const [row] = await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer: OLD_ISSUER, status: "active", displayName: over.subject, ...over })
    .returning();
  if (!row) throw new Error("no principal");
  return row;
}

const allPrincipals = () => t.db.select().from(principalTable).orderBy(asc(principalTable.createdAt));
const bySubject = async (subject: string) =>
  t.db
    .select()
    .from(principalTable)
    .where(and(eq(principalTable.issuer, local.issuer), eq(principalTable.subject, subject)));
// admin_audit is append-only, so only the rows this test wrote.
let auditsBefore = new Set<string>();
const linkAudits = async () =>
  (
    await t.db
      .select()
      .from(adminAudit)
      .where(eq(adminAudit.command, "provisioning link"))
      .orderBy(asc(adminAudit.id))
  ).filter((row) => !auditsBefore.has(row.id));

async function expectProblem(res: Response, status: number, slug: string) {
  expect(res.status).toBe(status);
  expect(await res.json()).toMatchObject({ type: `${PROBLEM}${slug}` });
}

async function expectUserinfoRefusal(res: Response) {
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    type: `${PROBLEM}principal_not_provisioned`,
    detail: REFUSED_DETAIL,
  });
}

beforeAll(async () => {
  t = await testApp();
  local = await LocalIssuer.start(RESOURCE);
});

afterAll(async () => {
  await local?.stop();
  await t?.stop();
});

beforeEach(async () => {
  await removeAllUsers(t);
  await t.db.delete(principalTable);
  local.userinfo = "ok";
  local.userinfoEndpoint = undefined;
  local.userinfoClaims.clear();
  local.userinfoDelayMs = 0;
  local.userinfoRefusedTokens.clear();
  local.userinfoAuthorizations = [];
  local.discovery = "ok";
  local.fetches = { discovery: 0, jwks: 0, userinfo: 0, redirectedUserinfo: 0 };
  auditsBefore = new Set((await t.db.select({ id: adminAudit.id }).from(adminAudit)).map((r) => r.id));
});

describe("bootstrap subject", () => {
  const boot = (mode = "off") => appWith({ OIDC_BOOTSTRAP_SUBJECT: "owner-sub", OIDC_PROVISIONING: mode });

  it("creates the first principal under off, with no scope and no userinfo call", async () => {
    const token = await sign("owner-sub", { scope: "openid", preferred_username: "ops" });
    const res = await me(boot(), token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ displayName: "ops", kind: "user", scopes: [] });
    const [row] = await bySubject("owner-sub");
    expect(row).toMatchObject({ kind: "user", status: "active", displayName: "ops", username: "ops" });
    expect(local.fetches.userinfo).toBe(0);
  });

  it("does not call userinfo under off even with no display claims", async () => {
    const res = await me(boot(), await sign("owner-sub"));
    expect(res.status).toBe(200);
    expect((await bySubject("owner-sub"))[0]?.displayName).toBe("owner-sub");
    expect(local.fetches.userinfo).toBe(0);
  });

  it("fills display from userinfo, best effort, in create mode", async () => {
    local.userinfoClaims.set("owner-sub", { name: "Owner Person" });
    expect((await me(boot("create"), await sign("owner-sub", { scope: "openid" }))).status).toBe(200);
    expect((await bySubject("owner-sub"))[0]?.displayName).toBe("Owner Person");
    expect(local.fetches.userinfo).toBe(1);
  });

  it("labels a client-credentials bootstrap subject service", async () => {
    const token = await sign("owner-sub", { client_id: "owner-sub" });
    expect((await me(boot(), token)).status).toBe(200);
    expect((await bySubject("owner-sub"))[0]?.kind).toBe("service");
  });

  it("matches the subject exactly", async () => {
    await expectProblem(await me(boot(), await sign("Owner-sub")), 403, "principal_not_provisioned");
    await expectProblem(await me(boot(), await sign("owner-sub ")), 403, "principal_not_provisioned");
    expect(await allPrincipals()).toEqual([]);
  });

  it("is ignored once a user principal exists, built-in or any issuer, active or not", async () => {
    await createUser(t, { username: "someone", password: PASSWORD, roles: ["driver"] });
    await expectProblem(await me(boot(), await sign("owner-sub")), 403, "principal_not_provisioned");
    await removeAllUsers(t);
    await t.db.delete(principalTable);
    await insertPrincipal({ subject: "x", status: "disabled" });
    await expectProblem(await me(boot(), await sign("owner-sub")), 403, "principal_not_provisioned");
    expect(await bySubject("owner-sub")).toEqual([]);
  });

  it("is ignored once a service principal exists", async () => {
    await insertPrincipal({ subject: "svc", kind: "service", issuer: local.issuer });
    await expectProblem(await me(boot(), await sign("owner-sub")), 403, "principal_not_provisioned");
  });

  it("ignores device principals when counting", async () => {
    await insertPrincipal({ subject: "truck-1", kind: "device", issuer: "device" });
    expect((await me(boot(), await sign("owner-sub"))).status).toBe(200);
  });

  it("falls through to the mode once ignored", async () => {
    await insertPrincipal({ subject: "x" });
    const res = await me(boot("create"), await sign("owner-sub"));
    expect(res.status).toBe(200);
  });

  it("creates one principal when the first requests arrive together", async () => {
    const app = boot();
    const token = await sign("owner-sub");
    const answers = await Promise.all(Array.from({ length: 12 }, () => me(app, token)));
    expect(answers.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(await allPrincipals()).toHaveLength(1);
  });

  it("counts again under the lock, so a principal committed while it waited ends bootstrap", async () => {
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      // What any other provisioning write holds while it inserts.
      await client.query("select pg_advisory_xact_lock_shared($1::bigint)", [BOOTSTRAP_LOCK]);
      await client.query(
        "insert into principal (id, kind, issuer, subject, display_name) values ($1, 'user', $2, 'first', 'first')",
        [uuidv7(), OLD_ISSUER],
      );
      const pending = me(boot(), await sign("owner-sub"));
      // Past the unlocked pre-check, which cannot see the uncommitted row, and
      // waiting for the lock.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query("commit");
      await expectProblem(await pending, 403, "principal_not_provisioned");
    } finally {
      client.release();
    }
    expect(await bySubject("owner-sub")).toEqual([]);
  });

  it("ignores a userinfo refusal for its label under link mode", async () => {
    local.userinfo = "unauthorized";
    const res = await me(boot("link-verified-email"), await sign("owner-sub", { scope: "openid" }));
    expect(res.status).toBe(200);
    expect((await bySubject("owner-sub"))[0]?.displayName).toBe("owner-sub");
  });

  it("keeps a userinfo refusal when bootstrap ends under the lock and linking needs the email", async () => {
    local.userinfo = "forbidden";
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("select pg_advisory_xact_lock_shared($1::bigint)", [BOOTSTRAP_LOCK]);
      await client.query(
        "insert into principal (id, kind, issuer, subject, display_name) values ($1, 'user', $2, 'first', 'first')",
        [uuidv7(), OLD_ISSUER],
      );
      const pending = me(boot("link-verified-email"), await sign("owner-sub"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await client.query("commit");
      await expectUserinfoRefusal(await pending);
    } finally {
      client.release();
    }
    expect(await bySubject("owner-sub")).toEqual([]);
    expect(local.fetches.userinfo).toBe(1);
  });

  it("creates only the bootstrap subject while another subject is created at the same time", async () => {
    const app = boot("create");
    const [a, b] = await Promise.all([me(app, await sign("owner-sub")), me(app, await sign("someone-else"))]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(await allPrincipals()).toHaveLength(2);
  });
});

describe("OIDC_PROVISIONING=off", () => {
  it("refuses an unmapped subject, writes nothing and calls no userinfo", async () => {
    const token = await sign("stranger", { email: "s@example.com" });
    await expectProblem(await me(off(), token), 403, "principal_not_provisioned");
    expect(await allPrincipals()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("refuses a service account until it is pre-registered", async () => {
    const token = await local.mintClientCredentials({
      clientId: "svc-reports",
      scopes: ["olliefms:events:read"],
    });
    await expectProblem(await me(off(), token), 403, "principal_not_provisioned");
    await insertPrincipal({ subject: "svc-reports", issuer: local.issuer });
    const res = await me(off(), token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: "service" });
  });
});

describe("OIDC_PROVISIONING=create", () => {
  it("creates a principal for a token with a catalog scope", async () => {
    const token = await sign("new-1", {
      preferred_username: "newbie",
      name: "New Person",
      email: " New@Example.COM ",
      email_verified: true,
    });
    const res = await me(create(), token);
    expect(res.status).toBe(200);
    const [row] = await bySubject("new-1");
    expect(row).toMatchObject({
      kind: "user",
      status: "active",
      displayName: "newbie",
      username: "newbie",
      name: "New Person",
      email: "new@example.com",
      emailVerified: true,
    });
    expect(await res.json()).toMatchObject({ id: row?.id, displayName: "newbie" });
    expect(local.fetches.userinfo).toBe(0);
  });

  it("labels name, else sub", async () => {
    await me(create(), await sign("n-1", { name: "Only Name" }));
    expect((await bySubject("n-1"))[0]?.displayName).toBe("Only Name");
    local.userinfo = "down";
    await me(create(), await sign("n-2"));
    expect((await bySubject("n-2"))[0]).toMatchObject({ displayName: "n-2", username: null, name: null });
  });

  it("refuses a token with no catalog scope and writes nothing", async () => {
    await expectProblem(
      await me(create(), await sign("n-3", { scope: "openid profile olliefms:nope" })),
      403,
      "principal_not_provisioned",
    );
    expect(await allPrincipals()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("stores email and email_verified only when well typed", async () => {
    await me(create(), await sign("e-1", { email: "a@example.com", email_verified: "true" }));
    expect((await bySubject("e-1"))[0]).toMatchObject({ email: "a@example.com", emailVerified: false });
    await me(create(), await sign("e-2", { email: ["a@example.com"], email_verified: true }));
    expect((await bySubject("e-2"))[0]).toMatchObject({ email: null, emailVerified: false });
    await me(create(), await sign("e-3", { email: "x@internal.invalid", email_verified: true }));
    expect((await bySubject("e-3"))[0]).toMatchObject({ email: null, emailVerified: false });
    await me(create(), await sign("e-4", { email: `${"a".repeat(250)}@example.com`, email_verified: true }));
    expect((await bySubject("e-4"))[0]).toMatchObject({ email: null, emailVerified: false });
  });

  it("creates a service principal with no email for a client-credentials token", async () => {
    const token = await local.mintClientCredentials({
      clientId: "svc-new",
      scopes: ["olliefms:events:read"],
    });
    expect((await me(create(), token)).status).toBe(200);
    expect((await bySubject("svc-new"))[0]).toMatchObject({ kind: "service", email: null });
  });

  it("creates one principal when the first requests arrive together", async () => {
    const app = create();
    const token = await sign("racer", { preferred_username: "racer" });
    const answers = await Promise.all(Array.from({ length: 16 }, () => me(app, token)));
    expect(answers.map((r) => r.status)).toEqual(Array(16).fill(200));
    expect(await bySubject("racer")).toHaveLength(1);
  });

  it("makes two principals for two subjects with the same email", async () => {
    const claims = { email: "shared@example.com", email_verified: true };
    expect((await me(create(), await sign("one", claims))).status).toBe(200);
    expect((await me(create(), await sign("two", claims))).status).toBe(200);
    expect(await allPrincipals()).toHaveLength(2);
  });

  it("fills display from userinfo when the token has none, and ignores a failure", async () => {
    local.userinfoClaims.set("ui-1", { preferred_username: "from-userinfo", email: "u@example.com" });
    expect((await me(create(), await sign("ui-1"))).status).toBe(200);
    // Display only: an address from userinfo is not stored under create.
    expect((await bySubject("ui-1"))[0]).toMatchObject({ displayName: "from-userinfo", email: null });
    expect(local.userinfoAuthorizations.at(-1)).toMatch(/^Bearer ey/);
    local.userinfo = "server-error";
    expect((await me(create(), await sign("ui-2"))).status).toBe(200);
    expect((await bySubject("ui-2"))[0]?.displayName).toBe("ui-2");
  });

  it.each([["unauthorized"], ["forbidden"]] as const)(
    "ignores userinfo %s, which is only for display",
    async (behaviour) => {
      local.userinfo = behaviour;
      expect((await me(create(), await sign("ui-refused"))).status).toBe(200);
      expect((await bySubject("ui-refused"))[0]?.displayName).toBe("ui-refused");
      expect(local.fetches.userinfo).toBe(1);
    },
  );

  it("never calls userinfo when the token has display claims, or with OIDC_USERINFO=off", async () => {
    await me(create(), await sign("d-1", { name: "Named" }));
    await me(create({ OIDC_USERINFO: "off" }), await sign("d-2"));
    expect(local.fetches.userinfo).toBe(0);
    expect((await bySubject("d-2"))[0]?.displayName).toBe("d-2");
  });

  it("never provisions from a public route", async () => {
    const app = create();
    const res = await app.request("/v1/system/version", { headers: bearer(await sign("public-1")) });
    expect(res.status).toBe(200);
    expect(await allPrincipals()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("never provisions or calls userinfo for a token that fails verification", async () => {
    local.now = Date.now();
    const bad = await local.sign({ claims: { sub: "forged", aud: ["http://other.example.com"] } });
    await expectProblem(await me(create(), bad), 401, "invalid_token");
    await expectProblem(await me(link(), bad), 401, "invalid_token");
    expect(await allPrincipals()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("ignores roles and scope from userinfo", async () => {
    local.userinfoClaims.set("r-1", { roles: ["owner"], scope: "olliefms:system:admin" });
    const res = await me(create(), await sign("r-1", { scope: "olliefms:events:read" }));
    expect(await res.json()).toMatchObject({ scopes: ["olliefms:events:read"] });
  });

  it("applies the status check to the row it finds", async () => {
    await insertPrincipal({ subject: "gone", issuer: local.issuer, status: "disabled" });
    await expectProblem(await me(create(), await sign("gone")), 403, "principal_disabled");
  });
});

describe("OIDC_PROVISIONING=link-verified-email", () => {
  const verified = (email: string) => ({ email, email_verified: true });

  it("links an orphaned principal with the same verified address, keeping its id", async () => {
    const old = await insertPrincipal({
      subject: "old-sub",
      email: "Alice@Example.com",
      emailVerified: true,
      displayName: "alice-old",
    });
    const res = await me(link(), await sign("new-sub", { ...verified(" ALICE@example.COM"), name: "Alice" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: old.id, displayName: "Alice" });
    const [row] = await t.db.select().from(principalTable).where(eq(principalTable.id, old.id));
    expect(row).toMatchObject({ issuer: local.issuer, subject: "new-sub", displayName: "Alice" });
    expect(await allPrincipals()).toHaveLength(1);
    const audits = await linkAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      target: old.id,
      osUser: "(server)",
      result: "ok",
      detail: {
        principalId: old.id,
        fromIssuer: OLD_ISSUER,
        fromSubject: "old-sub",
        toIssuer: local.issuer,
        toSubject: "new-sub",
      },
    });
    expect(JSON.stringify(audits)).not.toContain("@");
    expect(await t.db.select().from(events)).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("links a built-in account and keeps its label when the token offers none", async () => {
    const user = await createUser(t, {
      username: "bob",
      password: PASSWORD,
      roles: ["driver"],
      email: "bob@example.com",
    });
    await t.db.update(principalTable).set({ emailVerified: true }).where(eq(principalTable.id, user.id));
    const res = await me(link(), await sign("bob-at-idp", verified("bob@example.com")));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: user.id, displayName: "bob" });
    const audits = await linkAudits();
    expect(audits[0]?.detail).toMatchObject({ fromIssuer: BUILTIN_ISSUER, fromSubject: user.id });
  });

  it("never links a principal whose own address is unverified", async () => {
    const old = await insertPrincipal({ subject: "old", email: "carl@example.com", emailVerified: false });
    expect((await me(link(), await sign("carl-new", verified("carl@example.com")))).status).toBe(200);
    const [unchanged] = await t.db.select().from(principalTable).where(eq(principalTable.id, old.id));
    expect(unchanged).toMatchObject({ issuer: OLD_ISSUER, subject: "old" });
    expect(await bySubject("carl-new")).toHaveLength(1);
    expect(await linkAudits()).toEqual([]);
  });

  it("never links on an unverified token address, a string true, or a reserved address", async () => {
    await insertPrincipal({ subject: "o1", email: "dan@example.com", emailVerified: true });
    await insertPrincipal({ subject: "o2", email: "eve@example.com", emailVerified: true });
    const app = link({ OIDC_USERINFO: "off" });
    await me(app, await sign("dan-new", { email: "dan@example.com", email_verified: false }));
    await me(app, await sign("eve-new", { email: "eve@example.com", email_verified: "true" }));
    await me(app, await sign("res-new", verified("eve@example.invalid")));
    expect(await linkAudits()).toEqual([]);
    expect(await allPrincipals()).toHaveLength(5);
  });

  it("never links across Unicode case mapping (a Kelvin sign is not a k)", async () => {
    const kelvin = "bob@\u212Api.example.com";
    const ascii = "bob@kpi.example.com";
    const victim = await insertPrincipal({ subject: "victim", email: ascii, emailVerified: true });
    expect((await me(link(), await sign("attacker-1", verified(kelvin)))).status).toBe(200);
    const odd = await insertPrincipal({ subject: "odd", email: kelvin, emailVerified: true });
    await t.db.update(principalTable).set({ emailVerified: false }).where(eq(principalTable.id, victim.id));
    expect((await me(link(), await sign("attacker-2", verified(ascii)))).status).toBe(200);
    expect(await linkAudits()).toEqual([]);
    for (const row of [victim, odd]) {
      const [now] = await t.db.select().from(principalTable).where(eq(principalTable.id, row.id));
      expect(now).toMatchObject({ issuer: OLD_ISSUER, subject: row.subject });
    }
  });

  it("links by a verified address from userinfo when the token has none", async () => {
    const old = await insertPrincipal({ subject: "o", email: "fay@example.com", emailVerified: true });
    local.userinfoClaims.set("fay-new", {
      email: "fay@example.com",
      email_verified: true,
      preferred_username: "fay",
    });
    const token = await sign("fay-new");
    const res = await me(link(), token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: old.id, displayName: "fay" });
    expect(local.userinfoAuthorizations).toEqual([`Bearer ${token}`]);
  });

  it("does not link by an unverified userinfo address", async () => {
    await insertPrincipal({ subject: "o", email: "gus@example.com", emailVerified: true });
    local.userinfoClaims.set("gus-new", { email: "gus@example.com", email_verified: "true" });
    expect((await me(link(), await sign("gus-new"))).status).toBe(200);
    expect(await linkAudits()).toEqual([]);
    expect(await bySubject("gus-new")).toHaveLength(1);
  });

  it.each([
    ["sub-mismatch"],
    ["bad-request"],
    ["not-found"],
    ["redirect"],
    ["non-json"],
    ["jwt-content-type"],
    ["oversize"],
    ["array"],
  ] as const)("treats userinfo %s as no address, and creates", async (behaviour) => {
    await insertPrincipal({ subject: "o", email: "hal@example.com", emailVerified: true });
    local.userinfoClaims.set("hal-new", { email: "hal@example.com", email_verified: true });
    local.userinfo = behaviour;
    expect((await me(link(), await sign("hal-new"))).status).toBe(200);
    expect(await linkAudits()).toEqual([]);
    expect((await bySubject("hal-new"))[0]).toMatchObject({ email: null, displayName: "hal-new" });
    expect(local.fetches.redirectedUserinfo).toBe(0);
  });

  it.each([["unauthorized"], ["forbidden"]] as const)(
    "refuses and writes nothing when userinfo answers %s, so a better token still links",
    async (behaviour) => {
      const old = await insertPrincipal({ subject: "o", email: "uma@example.com", emailVerified: true });
      local.userinfoClaims.set("uma-new", { email: "uma@example.com", email_verified: true });
      local.userinfo = behaviour;
      const app = link();
      await expectUserinfoRefusal(await me(app, await sign("uma-new")));
      expect(await allPrincipals()).toEqual([old]);
      expect(await linkAudits()).toEqual([]);

      local.userinfo = "ok";
      const res = await me(app, await sign("uma-new", { scope: "openid email olliefms:events:read" }));
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: old.id });
      expect(await allPrincipals()).toHaveLength(1);
      expect(await linkAudits()).toHaveLength(1);
    },
  );

  it("refuses a userinfo refusal even when no principal could be linked", async () => {
    local.userinfo = "unauthorized";
    await expectUserinfoRefusal(await me(link(), await sign("nobody-new")));
    expect(await allPrincipals()).toEqual([]);
  });

  it("does not need userinfo, so ignores its refusal, when the token has a verified address", async () => {
    local.userinfo = "unauthorized";
    expect((await me(link(), await sign("vic-new", verified("vic@example.com")))).status).toBe(200);
    expect(await bySubject("vic-new")).toHaveLength(1);
  });

  it("does not share one token's userinfo answer with another token", async () => {
    const old = await insertPrincipal({ subject: "o", email: "wes@example.com", emailVerified: true });
    local.userinfoClaims.set("wes-new", { email: "wes@example.com", email_verified: true });
    local.userinfoDelayMs = 400;
    const poor = await sign("wes-new");
    const good = await sign("wes-new", { scope: "openid email olliefms:events:read" });
    local.userinfoRefusedTokens.add(poor);
    const app = link();
    const first = me(app, poor);
    // The second arrives while the first token's call is still running.
    await expect.poll(() => local.fetches.userinfo).toBe(1);
    const second = me(app, good);
    await expectUserinfoRefusal(await first);
    const res = await second;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: old.id });
    expect(local.userinfoAuthorizations).toEqual([`Bearer ${poor}`, `Bearer ${good}`]);
    expect(await allPrincipals()).toHaveLength(1);
  });

  it.each([["server-error"], ["down"]] as const)(
    "answers 503 and writes nothing when userinfo has a %s",
    async (behaviour) => {
      local.userinfo = behaviour;
      const res = await me(link(), await sign("ivy-new"));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toMatch(/^\d+$/);
      expect(await res.json()).toMatchObject({ type: `${PROBLEM}dependency_unavailable` });
      expect(await allPrincipals()).toEqual([]);
    },
  );

  it("answers 503 when userinfo does not answer in time", async () => {
    local.userinfo = "slow";
    const userinfo = new RemoteUserinfo({ issuer: local.issuer, timeoutMs: 300, log: () => {} });
    const res = await me(link({}, { userinfo }), await sign("jay-new"));
    expect(res.status).toBe(503);
    expect(await allPrincipals()).toEqual([]);
  });

  it("refuses a userinfo_endpoint that is not https for an https issuer path", async () => {
    local.userinfoEndpoint = "http://userinfo.example.com/userinfo";
    await insertPrincipal({ subject: "o", email: "kim@example.com", emailVerified: true });
    local.userinfoClaims.set("kim-new", { email: "kim@example.com", email_verified: true });
    expect((await me(link(), await sign("kim-new"))).status).toBe(200);
    expect(await linkAudits()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("creates when the provider publishes no userinfo endpoint", async () => {
    local.userinfoEndpoint = null;
    expect((await me(link(), await sign("lee-new"))).status).toBe(200);
    expect(await bySubject("lee-new")).toHaveLength(1);
  });

  it("refuses more than one match and writes nothing", async () => {
    await insertPrincipal({ subject: "m1", email: "mo@example.com", emailVerified: true });
    await insertPrincipal({
      subject: "m2",
      issuer: BUILTIN_ISSUER,
      email: "MO@example.com",
      emailVerified: true,
    });
    await expectProblem(
      await me(link(), await sign("mo-new", verified("mo@example.com"))),
      403,
      "principal_ambiguous",
    );
    expect(await allPrincipals()).toHaveLength(2);
    expect(await linkAudits()).toEqual([]);
  });

  it("links a disabled principal, which stays disabled", async () => {
    const old = await insertPrincipal({
      subject: "o",
      email: "ned@example.com",
      emailVerified: true,
      status: "disabled",
    });
    await expectProblem(
      await me(link(), await sign("ned-new", verified("ned@example.com"))),
      403,
      "principal_disabled",
    );
    const [row] = await t.db.select().from(principalTable).where(eq(principalTable.id, old.id));
    expect(row).toMatchObject({ subject: "ned-new", issuer: local.issuer, status: "disabled" });
  });

  it("never links unlinked, device, service or configured-issuer principals", async () => {
    const targets = [
      await insertPrincipal({
        subject: "u",
        issuer: "unlinked",
        email: "x@example.com",
        emailVerified: true,
      }),
      await insertPrincipal({
        subject: "d",
        issuer: "device",
        kind: "device",
        email: "x@example.com",
        emailVerified: true,
      }),
      await insertPrincipal({ subject: "s", kind: "service", email: "x@example.com", emailVerified: true }),
      await insertPrincipal({
        subject: "c",
        issuer: local.issuer,
        email: "x@example.com",
        emailVerified: true,
      }),
    ];
    expect((await me(link(), await sign("x-new", verified("x@example.com")))).status).toBe(200);
    for (const target of targets) {
      const [row] = await t.db.select().from(principalTable).where(eq(principalTable.id, target.id));
      expect(row).toMatchObject({ issuer: target.issuer, subject: target.subject });
    }
    expect(await bySubject("x-new")).toHaveLength(1);
    expect(await linkAudits()).toEqual([]);
  });

  it("never links a machine token, and calls no userinfo for it", async () => {
    await insertPrincipal({ subject: "o", email: "svc@example.com", emailVerified: true });
    const token = await sign("svc-x", { client_id: "svc-x", ...verified("svc@example.com") });
    expect((await me(link(), token)).status).toBe(200);
    expect((await bySubject("svc-x"))[0]?.kind).toBe("service");
    expect(await linkAudits()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("refuses a token with no catalog scope, linking nothing and calling no userinfo", async () => {
    await insertPrincipal({ subject: "o", email: "oz@example.com", emailVerified: true });
    await expectProblem(
      await me(link(), await sign("oz-new", { scope: "openid", ...verified("oz@example.com") })),
      403,
      "principal_not_provisioned",
    );
    expect(await linkAudits()).toEqual([]);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("does not call userinfo with OIDC_USERINFO=off, and creates", async () => {
    await insertPrincipal({ subject: "o", email: "pat@example.com", emailVerified: true });
    local.userinfoClaims.set("pat-new", { email: "pat@example.com", email_verified: true });
    expect((await me(link({ OIDC_USERINFO: "off" }), await sign("pat-new"))).status).toBe(200);
    expect(local.fetches.userinfo).toBe(0);
    expect(await linkAudits()).toEqual([]);
  });

  it("does not call userinfo for a subject that already has a principal", async () => {
    await insertPrincipal({ subject: "known", issuer: local.issuer });
    expect((await me(link(), await sign("known"))).status).toBe(200);
    expect(local.fetches.userinfo).toBe(0);
  });

  it("links once when the first requests arrive together, with one userinfo call", async () => {
    const old = await insertPrincipal({ subject: "o", email: "quinn@example.com", emailVerified: true });
    local.userinfoClaims.set("quinn-new", { email: "quinn@example.com", email_verified: true });
    local.userinfoDelayMs = 150;
    const app = link();
    const token = await sign("quinn-new");
    const answers = await Promise.all(Array.from({ length: 10 }, () => me(app, token)));
    expect(answers.map((r) => r.status)).toEqual(Array(10).fill(200));
    for (const res of answers) expect(((await res.json()) as { id: string }).id).toBe(old.id);
    expect(await allPrincipals()).toHaveLength(1);
    expect(await linkAudits()).toHaveLength(1);
    expect(local.fetches.userinfo).toBe(1);
  });

  it("links one and creates the other when two subjects share an address at once", async () => {
    await insertPrincipal({ subject: "o", email: "ray@example.com", emailVerified: true });
    const app = link();
    const answers = await Promise.all([
      me(app, await sign("ray-a", verified("ray@example.com"))),
      me(app, await sign("ray-b", verified("ray@example.com"))),
    ]);
    expect(answers.map((r) => r.status)).toEqual([200, 200]);
    expect(await allPrincipals()).toHaveLength(2);
    expect(await linkAudits()).toHaveLength(1);
  });
});

describe("userinfo discovery", () => {
  const setup = () => {
    const clock = { now: 1_000_000 };
    const logs: string[] = [];
    const userinfo = new RemoteUserinfo({
      issuer: local.issuer,
      now: () => clock.now,
      log: (message) => logs.push(message),
    });
    return { clock, logs, userinfo };
  };

  it.each([
    ["down", "unavailable"],
    ["wrong-issuer", "none"],
    ["non-json", "none"],
  ] as const)("keeps a %s discovery for 10 seconds, then picks up a success", async (behaviour, kind) => {
    const { clock, logs, userinfo } = setup();
    const token = await sign("disco");
    local.discovery = behaviour;
    expect(await userinfo.lookup(token, "disco")).toEqual({ kind });
    local.discovery = "ok";
    clock.now += 9_999;
    expect(await userinfo.lookup(token, "disco")).toEqual({ kind });
    expect(local.fetches.discovery).toBe(1);
    clock.now += 1;
    expect(await userinfo.lookup(token, "disco")).toMatchObject({ kind: "profile" });
    expect(local.fetches.discovery).toBe(2);
    expect(logs.join("\n")).not.toContain(token);
  });

  it("keeps an endpoint it may not use for 10 seconds, then picks up a good one", async () => {
    const { clock, userinfo } = setup();
    const token = await sign("disco");
    local.userinfoEndpoint = "http://userinfo.example.com/userinfo";
    expect(await userinfo.lookup(token, "disco")).toEqual({ kind: "none" });
    local.userinfoEndpoint = undefined;
    clock.now += 9_999;
    expect(await userinfo.lookup(token, "disco")).toEqual({ kind: "none" });
    expect(local.fetches.discovery).toBe(1);
    clock.now += 1;
    expect(await userinfo.lookup(token, "disco")).toMatchObject({ kind: "profile" });
    expect(local.fetches.discovery).toBe(2);
  });

  it("keeps a good answer for five minutes", async () => {
    const { clock, userinfo } = setup();
    const token = await sign("disco");
    await userinfo.lookup(token, "disco");
    clock.now += 5 * 60_000 - 1;
    await userinfo.lookup(token, "disco");
    expect(local.fetches.discovery).toBe(1);
    clock.now += 1;
    await userinfo.lookup(token, "disco");
    expect(local.fetches.discovery).toBe(2);
  });

  it("logs a refusal without the token or the subject", async () => {
    const { logs, userinfo } = setup();
    const token = await sign("secret-subject");
    local.userinfo = "unauthorized";
    expect(await userinfo.lookup(token, "secret-subject")).toEqual({ kind: "refused" });
    expect(logs).toEqual(["userinfo: status 401"]);
  });
});
