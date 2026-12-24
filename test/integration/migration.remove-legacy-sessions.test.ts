import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createDb, type Db } from "../../src/db/client.js";
import { migrationsFolderPath, runMigrations } from "../../src/db/migrate.js";
import { createEventBus } from "../../src/events/bus.js";
import { createAuthServer } from "../../src/idp/authServer.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { DEFAULT_TENANT_ID, setFallbackTenant } from "../../src/tenancy/context.js";
import type { TestApp } from "../helpers/app.js";
import { cliEnv } from "../helpers/cli.js";
import { endPool } from "../helpers/db.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";
import { firstPartyClient } from "../helpers/tokens.js";

// Migration 0029 removes every legacy (/v1/auth) session, and the grants made
// in one, before it constrains every session to the authorization server's
// kind. A populated database keeps its IdP sessions, their refresh tokens,
// passwords, passkeys and the username limiter rows.
const TARGET = 29;
// Empty: every sign-in asks whether the company has a server of its own.
const LATER_TABLES = {
  add: "create table company_sign_in (issuer text, enabled boolean, required boolean, recheck_days integer); create table company_identity (user_id uuid, issuer text, last_sign_in_at timestamptz); ",
  drop: "; drop table company_sign_in; drop table company_identity",
};
const LATER_COLUMNS = {
  add: `${LATER_TABLES.add}alter table principal add column time_zone text, add column distance_unit text, add column language text, add column signed_out_at timestamptz; alter table oauth_client add column metadata_expires_at timestamptz`,
  drop: `alter table principal drop column time_zone, drop column distance_unit, drop column language, drop column signed_out_at; alter table oauth_client drop column metadata_expires_at${LATER_TABLES.drop}`,
};

let container: StartedPostgreSqlContainer;
let pool: pg.Pool;
let db: Db;
let bus: Awaited<ReturnType<typeof createEventBus>>;
// What the token helpers read: an app on the database being migrated.
let t: TestApp;

function migrationsBefore(target: number): string {
  const dir = mkdtempSync(join(tmpdir(), "olliefms-migrations-"));
  cpSync(migrationsFolderPath(), dir, { recursive: true });
  const path = join(dir, "meta", "_journal.json");
  const journal = JSON.parse(readFileSync(path, "utf8")) as { entries: Array<{ idx: number }> };
  journal.entries = journal.entries.filter((entry) => entry.idx < target);
  writeFileSync(path, JSON.stringify(journal));
  return dir;
}

async function migrateBefore(target: number) {
  const dir = migrationsBefore(target);
  const saved = process.env.MIGRATIONS_DIR;
  process.env.MIGRATIONS_DIR = dir;
  try {
    await runMigrations(pool);
  } finally {
    if (saved === undefined) delete process.env.MIGRATIONS_DIR;
    else process.env.MIGRATIONS_DIR = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}

const rows = async <T>(query: string, params: unknown[] = []) =>
  (await pool.query(query, params)).rows as T[];

const LIMITER_KEYS = [
  "name:ops",
  "name:ops net:203.0.113.0/24",
  "pace:name:ops",
  "mail:ops@example.test",
  "mail:ops@example.test net:203.0.113.0/24",
  "pace:mail:ops@example.test",
];

// Grants, by name: the refresh token each was issued, and its session.
const seeded = {
  userId: "",
  clientId: "",
  legacyRefresh: "",
  // The legacy grant's refresh token after one rotation: the same chain.
  legacyRotated: "",
  idpRefresh: "",
  orphanRefresh: "",
  idpSessionId: "",
  legacySessionId: "",
};

// The code flow with offline_access in a fresh IdP session: its refresh
// token and that session's id.
async function grant(clientId: string) {
  const kit = oauthKit(t);
  const session = await kit.issueSession(seeded.userId);
  const tokens = await kit.codeFlow({
    cookie: kit.idpCookie(session),
    clientId,
    scope: "openid offline_access olliefms:me:read",
  });
  if (!tokens.refresh_token) throw new Error("no refresh token");
  const [row] = await rows<{ id: string }>("select id from session where token = $1", [session]);
  return { refresh: tokens.refresh_token, sessionId: row?.id ?? "" };
}

beforeAll(async () => {
  // A server without a tenancy module works in the default tenant.
  setFallbackTenant(DEFAULT_TENANT_ID);
  container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
  const created = createDb(container.getConnectionUri());
  pool = created.pool;
  db = created.db;
  await migrateBefore(TARGET);
  expect(
    (
      await rows<{ c: string }>(
        "select column_name as c from information_schema.columns where table_name = 'session'",
      )
    ).map((r) => r.c),
  ).toContain("scopes");
  // Today's code writes principal and client columns added since (migrations 0053
  // and 0083): lend them for the seeding, and take them away before migrating on.
  await pool.query(LATER_COLUMNS.add);

  // Today's code on yesterday's schema issues real grants, as the server did.
  const config = loadConfig(cliEnv(container.getConnectionUri(), { RATE_LIMIT: "off" }));
  const authServer = createAuthServer(db, config);
  bus = await createEventBus(db, pool);
  const app = buildApp({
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
  seeded.userId = (
    await createUser(t, {
      username: "ops",
      email: "ops@example.test",
      password: "x".repeat(12),
      roles: ["owner"],
    })
  ).id;
  seeded.clientId = await firstPartyClient(t);

  // A grant made in what becomes a legacy session (#14's test path signed in
  // with one), and its access-token row.
  const legacy = await grant(seeded.clientId);
  seeded.legacyRefresh = legacy.refresh;
  const rotated = await oauthKit(t).refresh(legacy.refresh, seeded.clientId);
  if (rotated.res.status !== 200) throw new Error(`rotation: ${rotated.res.status}`);
  seeded.legacyRotated = rotated.body.refresh_token as string;
  seeded.legacySessionId = legacy.sessionId;
  await pool.query("update session set kind = 'legacy' where id = $1", [legacy.sessionId]);
  await pool.query(
    `insert into oauth_access_token (id, client_id, session_id, user_id, scopes)
     values (gen_random_uuid(), $1, $2, $3, '{openid}')`,
    [seeded.clientId, legacy.sessionId, seeded.userId],
  );
  // And one whose refresh token is a legacy session's, its session_id since lost.
  await pool.query(
    `insert into oauth_access_token (id, client_id, refresh_id, user_id, scopes)
     select gen_random_uuid(), client_id, id, user_id, '{openid}' from oauth_refresh_token where session_id = $1`,
    [legacy.sessionId],
  );
  // A grant in an IdP session, which stays.
  const idp = await grant(seeded.clientId);
  seeded.idpRefresh = idp.refresh;
  seeded.idpSessionId = idp.sessionId;
  // A grant whose IdP session was signed out since: session_id NULL, which stays.
  const orphan = await grant(seeded.clientId);
  seeded.orphanRefresh = orphan.refresh;
  await pool.query("delete from session where id = $1", [orphan.sessionId]);

  // Two more legacy sessions, one narrowed, as /v1/auth/sign-in wrote them.
  for (const [token, scopes] of [
    ["legacy-full", null],
    ["legacy-narrowed", ["trips:read"]],
  ] as const) {
    await pool.query(
      `insert into session (id, user_id, token, expires_at, updated_at, kind, scopes)
       values (gen_random_uuid(), $1, $2, now() + interval '30 days', now(), 'legacy', $3)`,
      [seeded.userId, token, scopes],
    );
  }
  for (const key of LIMITER_KEYS) {
    await pool.query(
      "insert into auth_failure (key, failures, next_allowed_at) values ($1, 2, now() + interval '1 minute')",
      [key],
    );
  }
  for (const key of ["name:ops net:203.0.113.0/24", "mail:ops@example.test net:203.0.113.0/24"]) {
    await pool.query(
      "insert into auth_known_network (key, user_id, last_sign_in_at) values ($1, $2, now())",
      [key, seeded.userId],
    );
  }
  // A consent the user gave the client, which no session anchors.
  await pool.query(
    `insert into oauth_consent (id, client_id, user_id, scopes, created_at)
     values (gen_random_uuid(), $1, $2, '{openid,olliefms:me:read}', now())`,
    [seeded.clientId, seeded.userId],
  );
  await pool.query(
    `insert into passkey (id, user_id, public_key, credential_id, counter, device_type, backed_up)
     values (gen_random_uuid(), $1, 'key', 'cred-ops', 0, 'singleDevice', false)`,
    [seeded.userId],
  );

  await pool.query(LATER_COLUMNS.drop);
  await runMigrations(pool);
});

afterAll(async () => {
  await bus?.stop();
  await endPool(pool);
  await container.stop();
});

const refresh = (token: string) => oauthKit(t).refresh(token, seeded.clientId);

describe("migration 0029", () => {
  it("leaves only the IdP session", async () => {
    expect(await rows("select id, kind from session")).toEqual([{ id: seeded.idpSessionId, kind: "idp" }]);
  });

  it("deletes the grants made in a legacy session, and keeps the others", async () => {
    const refreshRows = await rows<{ session_id: string | null }>(
      "select session_id from oauth_refresh_token order by session_id nulls last",
    );
    expect(refreshRows).toEqual([{ session_id: seeded.idpSessionId }, { session_id: null }]);
    expect(await rows("select id from oauth_access_token")).toEqual([]);
  });

  it("refuses the legacy session's refresh token, and still refreshes the others", async () => {
    for (const token of [seeded.legacyRotated, seeded.legacyRefresh]) {
      const legacy = await refresh(token);
      expect(legacy.res.status).toBe(400);
      expect(legacy.body.error).toBe("invalid_grant");
    }
    expect((await refresh(seeded.idpRefresh)).res.status).toBe(200);
    expect((await refresh(seeded.orphanRefresh)).res.status).toBe(200);
  });

  it("keeps only the username limiter rows and known networks", async () => {
    expect(
      (await rows<{ key: string }>("select key from auth_failure order by key")).map((r) => r.key),
    ).toEqual(["name:ops", "name:ops net:203.0.113.0/24", "pace:name:ops"]);
    expect((await rows<{ key: string }>("select key from auth_known_network")).map((r) => r.key)).toEqual([
      "name:ops net:203.0.113.0/24",
    ]);
  });

  it("keeps the user's consents", async () => {
    expect(
      await rows("select client_id, user_id from oauth_consent where user_id = $1", [seeded.userId]),
    ).toEqual([{ client_id: seeded.clientId, user_id: seeded.userId }]);
  });

  it("keeps the password and the passkey", async () => {
    expect(await rows("select provider_id from account where user_id = $1", [seeded.userId])).toEqual([
      { provider_id: "credential" },
    ]);
    expect(await rows("select credential_id from passkey where user_id = $1", [seeded.userId])).toEqual([
      { credential_id: "cred-ops" },
    ]);
  });

  it("drops session.scopes, and admits only an IdP session, with its kind written", async () => {
    expect(
      (
        await rows<{ c: string }>(
          "select column_name as c from information_schema.columns where table_name = 'session'",
        )
      ).map((r) => r.c),
    ).not.toContain("scopes");
    const insert = (kind: string | null) =>
      pool.query(
        `insert into session (id, user_id, token, expires_at, updated_at${kind === null ? "" : ", kind"})
         values (gen_random_uuid(), $1, gen_random_uuid()::text, now() + interval '1 day', now()${kind === null ? "" : ", $2"})`,
        kind === null ? [seeded.userId] : [seeded.userId, kind],
      );
    await expect(insert("legacy")).rejects.toMatchObject({ constraint: "session_kind_idp" });
    await expect(insert(null)).rejects.toMatchObject({ code: "23502" });
    await insert("idp");
  });
});
