import { createHash, randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { isRealEmail } from "../../src/core/auth/email.js";
import { createDb, type Db } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { createEventBus } from "../../src/events/bus.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { createAccountStore } from "../../src/idp/accountStore.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { DEFAULT_TENANT_ID, setFallbackTenant } from "../../src/tenancy/context.js";
import { from, type TestApp } from "../helpers/app.js";
import { cliEnv, json } from "../helpers/cli.js";
import { endPool } from "../helpers/db.js";
import { accessTokenFor, signInWithPassword } from "../helpers/tokens.js";

// The migration that adds the principal table and backfills it.
const TARGET = 18;
const PASSWORD = "correct horse battery";

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let db: Db;
let app: ReturnType<typeof buildApp>;
let bus: Awaited<ReturnType<typeof createEventBus>>;
// What the token helpers read: the app, its database and its authorization server.
let t: TestApp;

// A migrations folder that stops before the target.
function previousMigrations(): string {
  const dir = mkdtempSync(join(tmpdir(), "olliefms-migrations-"));
  cpSync(migrationsFolderPath(), dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ idx: number }> };
  journal.entries = journal.entries.filter((entry) => entry.idx < TARGET);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, "0")}`;

type Seed = {
  id: string;
  username: string | null;
  name: string;
  email: string;
  verified: boolean;
  status: string;
};

const seed = (n: number, over: Partial<Seed> = {}): Seed => ({
  id: id(n),
  username: `user${n}`,
  name: `User ${n}`,
  email: `user${n}@example.com`,
  verified: true,
  status: "active",
  ...over,
});

// Every spelling of "no address", and look-alikes that are real addresses.
const PLACEHOLDERS = [
  "a@local.invalid",
  "B@LOCAL.INVALID",
  "c@invalid",
  "d@Invalid",
  "e@mail.local.invalid",
  "f@local.invalid.",
  "g@local.invalid..",
  "h@x@invalid",
];
const REAL = ["i@invalid.example.com", "j@notinvalid", "k@example.invalidx", "l.invalid@example.com"];

const SEEDS: Seed[] = [
  seed(1),
  seed(2, { status: "disabled" }),
  seed(3, { status: "inactive" }),
  seed(4, { status: "ACTIVE" }),
  seed(5, { status: "" }),
  seed(6, { username: null, name: "Name Only", verified: false }),
  seed(7, { username: null, name: "" }),
  seed(8, { username: "", name: "Blank Username" }),
  ...PLACEHOLDERS.map((email, i) => seed(100 + i, { email })),
  ...REAL.map((email, i) => seed(200 + i, { email })),
];

// Created through better-auth on the old schema, with every kind of credential.
const held = { userId: "", session: "", apiKey: "", deviceId: id(900), deviceSecret: "" };
const gone = { userId: "", session: "" };
// An event a key wrote, and the key's id.
const JOURNALLED_KEY = id(901);

const CONFIG = () => loadConfig(cliEnv(container.getConnectionUri(), { RATE_LIMIT: "off" }));

async function withCredentials(username: string, status: string) {
  const ctx = await createAccountStore(db, CONFIG()).$context;
  const user = await ctx.internalAdapter.createUser(
    {
      name: username,
      email: `${username}@local.invalid`,
      emailVerified: false,
      username,
      displayUsername: username,
      roles: ["owner"],
      extraScopes: [],
      status: "active",
    },
    { method: "admin" },
  );
  await ctx.internalAdapter.linkAccount({
    userId: user.id,
    providerId: "credential",
    accountId: user.id,
    password: await ctx.password.hash(PASSWORD),
  });
  const session = randomBytes(24).toString("base64url");
  await pool.query(
    `insert into session (id, user_id, token, expires_at, updated_at)
     values (gen_random_uuid(), $1, $2, now() + interval '30 days', now())`,
    [user.id, session],
  );
  // As the removed api-key plugin stored one: the key's SHA-256, never the key.
  const apiKey = `olld_${randomBytes(32).toString("hex")}`;
  await pool.query(
    `insert into apikey (id, name, reference_id, key, created_at, updated_at, metadata)
     values (gen_random_uuid(), 'old', $1, $2, now(), now(), $3)`,
    [
      user.id,
      createHash("sha256").update(apiKey).digest("base64url"),
      JSON.stringify({ scopes: ["me:read"] }),
    ],
  );
  await pool.query(`update "user" set status = $2 where id = $1`, [user.id, status]);
  return { userId: user.id, session, apiKey };
}

beforeAll(async () => {
  // A server without a tenancy module works in the default tenant.
  setFallbackTenant(DEFAULT_TENANT_ID);
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  const created = createDb(container.getConnectionUri());
  pool = created.pool;
  db = created.db;
  const before = previousMigrations();
  const saved = process.env.MIGRATIONS_DIR;
  process.env.MIGRATIONS_DIR = before;
  try {
    await runMigrations(pool);
  } finally {
    if (saved === undefined) delete process.env.MIGRATIONS_DIR;
    else process.env.MIGRATIONS_DIR = saved;
    rmSync(before, { recursive: true, force: true });
  }
  expect((await pool.query("select to_regclass('principal') as found")).rows).toEqual([{ found: null }]);

  for (const s of SEEDS) {
    await pool.query(
      `insert into "user" (id, username, name, email, email_verified, status)
       values ($1, $2, $3, $4, $5, $6)`,
      [s.id, s.username, s.name, s.email, s.verified, s.status],
    );
  }
  Object.assign(held, await withCredentials("keeper", "active"));
  Object.assign(gone, await withCredentials("leaver", "disabled"));
  await pool.query(
    `insert into events (type, entity_kind, entity_id, actor_kind, actor_id, on_behalf_of_user_id)
     values ('legacy.made', 'legacy', 'l1', 'apikey', $1, $2)`,
    [JOURNALLED_KEY, held.userId],
  );
  held.deviceSecret = randomBytes(32).toString("hex");
  await pool.query(
    `insert into device_sessions (id, user_id, device_name, platform, secret_hash)
     values ($1, $2, 'phone', 'ios', $3)`,
    [held.deviceId, held.userId, createHash("sha256").update(held.deviceSecret).digest("hex")],
  );

  await runMigrations(pool);

  const config = CONFIG();
  const authServer = createAuthServer(db, config);
  bus = await createEventBus(db, pool);
  app = buildApp({
    db,
    builtin: createBuiltinAccounts({ db, config, authServer }),
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
    notificationBus: bus.notifications,
  });
  t = {
    app,
    db,
    pool,
    config,
    authServer,
    eventBus: bus,
    notificationBus: bus.notifications,
  } as unknown as TestApp;
});

afterAll(async () => {
  await bus?.stop();
  await endPool(pool);
  await container.stop();
});

const principalOf = async (principalId: string) =>
  (await pool.query("select * from principal where id = $1", [principalId])).rows[0];

describe("backfilling principals", () => {
  it("makes exactly one builtin principal per user, with the user's id and a text subject", async () => {
    const { rows } = await pool.query(`
      select count(*)::int as users,
        count(p.id)::int as matched,
        (select count(*)::int from principal) as principals
      from "user" u
      left join principal p
        on p.id = u.id and p.issuer = 'builtin' and p.subject = u.id::text and p.kind = 'user'`);
    expect(rows).toEqual([
      { users: SEEDS.length + 2, matched: SEEDS.length + 2, principals: SEEDS.length + 2 },
    ]);
  });

  it.each([
    [1, "active"],
    [2, "disabled"],
    [3, "disabled"],
    [4, "disabled"],
    [5, "disabled"],
  ])("maps the status of user %i to %s and leaves the user row alone", async (n, status) => {
    expect((await principalOf(id(n))).status).toBe(status);
    const { rows } = await pool.query(`select status from "user" where id = $1`, [id(n)]);
    expect(rows).toEqual([{ status: SEEDS.find((s) => s.id === id(n))?.status }]);
  });

  it("copies the profile, with a display name of the name, else the username, else the id", async () => {
    expect(await principalOf(id(1))).toMatchObject({
      display_name: "User 1",
      username: "user1",
      name: "User 1",
      email: "user1@example.com",
      email_verified: true,
      last_seen_at: null,
    });
    expect(await principalOf(id(6))).toMatchObject({
      display_name: "Name Only",
      username: null,
      email: "user6@example.com",
      email_verified: false,
    });
    expect(await principalOf(id(7))).toMatchObject({ display_name: id(7), username: null, name: "" });
    expect(await principalOf(id(8))).toMatchObject({ display_name: "Blank Username" });
  });

  it.each(PLACEHOLDERS.map((email, i) => [email, 100 + i] as const))(
    "never copies the placeholder %s, nor its verified flag",
    async (email, n) => {
      expect(isRealEmail(email)).toBe(false);
      expect(await principalOf(id(n))).toMatchObject({ email: null, email_verified: false });
    },
  );

  it.each(REAL.map((email, i) => [email, 200 + i] as const))(
    "copies the real address %s",
    async (email, n) => {
      expect(isRealEmail(email)).toBe(true);
      expect(await principalOf(id(n))).toMatchObject({ email, email_verified: true });
    },
  );

  it("adds a deferred foreign key from user.id to principal.id", async () => {
    const { rows } = await pool.query(`
      select condeferrable, condeferred, confrelid::regclass::text as target
      from pg_constraint where conrelid = '"user"'::regclass and contype = 'f'
        and confrelid <> 'tenant'::regclass`);
    expect(rows).toEqual([{ condeferrable: true, condeferred: true, target: "principal" }]);
  });
});

const me = (token: string) => app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

describe("no existing user loses access on upgrade", () => {
  it("keeps the account: its principal is who a new access token resolves to", async () => {
    // A session is no /v1 credential since #18; the client signs in again at /idp.
    expect((await me(held.session)).status).toBe(401);
    const { token } = await accessTokenFor(t, "keeper");
    const res = await me(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: held.userId, displayName: "keeper" });
  });

  it("refuses an API key issued before the upgrade, and has dropped its table", async () => {
    const res = await me(held.apiKey);
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer error="invalid_token", error_description="malformed token", ' +
        'resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
    );
    expect((await pool.query("select to_regclass('apikey') as found")).rows).toEqual([{ found: null }]);
  });

  it("leaves an event an API key wrote as it was, and serves it", async () => {
    const { rows } = await pool.query(
      "select actor_kind, actor_id, on_behalf_of_user_id from events where entity_kind = 'legacy'",
    );
    expect(rows).toEqual([
      { actor_kind: "apikey", actor_id: JOURNALLED_KEY, on_behalf_of_user_id: held.userId },
    ]);
    registerEventVisibility("legacy", () => true);
    const res = await app.request("/v1/events?entityKind=legacy", {
      headers: (await accessTokenFor(t, "keeper")).headers,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { items: unknown[] }).items).toMatchObject([{ actorKind: "apikey" }]);
  });

  it("keeps the password, which signs in at the authorization server", async () => {
    expect((await signInWithPassword(t, "keeper", PASSWORD)).token).toBeTypeOf("string");
  });

  // Migration 0021 later removed device sessions; that one's own test covers it.
  it("leaves no device session from before the migration, and no device", async () => {
    const res = await app.request(
      `/v1/devices/${held.deviceId}/unlock`,
      json({ secret: held.deviceSecret }),
      from("198.51.100.2"),
    );
    expect(res.status).toBe(401);
    expect((await pool.query("select to_regclass('device_sessions') as found")).rows).toEqual([
      { found: null },
    ]);
  });

  it("gives nothing back to a user who was disabled", async () => {
    expect((await me(gone.session)).status).toBe(401);
    await expect(signInWithPassword(t, "leaver", PASSWORD)).rejects.toThrow(/sign-in failed/);
  });
});
