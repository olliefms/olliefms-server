import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user as userTable } from "../../src/db/schema/auth.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { entitledScopes, type Role } from "../../src/idp/roles.js";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { seedTruck } from "../helpers/devices.js";
import { createUser, onWire } from "../helpers/fixtures.js";
import { closeGate, GATE_FUNCTION, oauthKit } from "../helpers/oauth.js";
import { accessTokenFor } from "../helpers/tokens.js";

// An access token outlives a change to its account. Wherever one administers
// accounts or creates something durable, what it may do is its scopes cut
// down to what the account is entitled to now, judged in the write's own
// transaction, and the account must be active: a token minted before a
// demotion is no way back to what was taken away.

const TYPE = "https://olliefms.org/problems/";
const DEMOTE_GATE = 7_401_001;

let t: TestApp;
const ids: Record<string, string> = {};
let clientId: string;

type Json = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

async function make(username: string, roles: Role[]) {
  ids[username] = (await createUser(t, { username, password: SECRETS.first, roles })).id;
  return ids[username] as string;
}

// An access token carrying every scope the roles give, as a first-party client
// would get it for the user.
async function tokenFor(userId: string, roles: Role[]) {
  const kit = oauthKit(t);
  const tokens = await kit.codeFlow({
    cookie: kit.idpCookie(await kit.issueSession(userId)),
    clientId,
    scope: onWire(entitledScopes(roles, [])).join(" "),
  });
  return { authorization: `Bearer ${tokens.access_token}` };
}

const rolesOf = async (id: string) =>
  (await t.db.select({ roles: userTable.roles }).from(userTable).where(eq(userTable.id, id)))[0]?.roles;

// Through the CLI's own operation, as another admin would.
const setRoles = (id: string, roles: Role[], as: Record<string, string>) =>
  call("PUT", `/v1/idp/users/${id}/roles`, as, { roles });

let bea: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  await t.db.execute(GATE_FUNCTION);
  clientId = (await oauthKit(t).client({ authMethod: "none", firstParty: true })).clientId;
  await make("bea", ["owner"]);
  bea = (await accessTokenFor(t, "bea")).headers;
});
afterAll(async () => {
  await t.stop();
});

describe("a demoted owner's old token", () => {
  it("cannot promote itself back, nor demote the other owner", async () => {
    const ann = await make("ann", ["owner"]);
    const old = await tokenFor(ann, ["owner"]);
    expect((await setRoles(ann, ["fleet_manager"], bea)).status).toBe(200);

    const back = await setRoles(ann, ["owner"], old);
    expect(back.status).toBe(403);
    expect(back.body.type).toBe(`${TYPE}insufficient_scope`);
    expect(back.body.requiredScope).toBe("olliefms:system:admin");
    const coup = await setRoles(ids.bea ?? "", ["driver"], old);
    expect(coup.status).toBe(403);
    expect(await rolesOf(ann)).toEqual(["fleet_manager"]);
    expect(await rolesOf(ids.bea ?? "")).toEqual(["owner"]);
    const refused = await t.db
      .select()
      .from(adminAudit)
      .where(sql`${adminAudit.command} = 'user role set' and ${adminAudit.target} = ${ann}`);
    expect(refused.at(-1)).toMatchObject({
      result: "refused",
      detail: { credentialKind: "token", refusal: "insufficient_scope" },
    });
  });

  it("cannot promote itself back while the demotion is still committing", async () => {
    const cleo = await make("cleo", ["owner"]);
    const old = await tokenFor(cleo, ["owner"]);
    await t.db.execute(
      sql.raw(`create trigger demote_gate before update on "user" for each row
               execute function test_gate(${DEMOTE_GATE})`),
    );
    try {
      const gate = await closeGate(t.pool, DEMOTE_GATE);
      // The demotion holds its locks at the gate, its roles not yet written.
      const demotion = setRoles(cleo, ["dispatcher"], bea);
      await gate.waiting();
      const back = setRoles(cleo, ["owner"], old);
      // The token's request is waiting too before the demotion goes on.
      for (let i = 0; ; i++) {
        const { rows } = await t.pool.query<{ n: string }>(
          "select count(*) as n from pg_locks where not granted",
        );
        if (Number(rows[0]?.n) >= 2) break;
        if (i > 400) throw new Error("the token's request never waited");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await gate.open();
      expect((await demotion).status).toBe(200);
      const answer = await back;
      expect(answer.status).toBe(403);
      expect(answer.body.type).toBe(`${TYPE}insufficient_scope`);
      expect(await rolesOf(cleo)).toEqual(["dispatcher"]);
    } finally {
      await t.db.execute(sql.raw(`drop trigger if exists demote_gate on "user"`));
    }
  });

  it("gets no replay of a response recorded before the demotion", async () => {
    const dora = await make("dora", ["owner"]);
    const target = await make("tess", ["dispatcher"]);
    const old = await tokenFor(dora, ["owner"]);
    const key = { "idempotency-key": "authority-replay-1" };
    const first = await call("PUT", `/v1/idp/users/${target}/roles`, old, { roles: ["driver"] }, key);
    expect(first.status).toBe(200);
    expect((await setRoles(dora, ["fleet_manager"], bea)).status).toBe(200);
    // Still holds users:write, but no longer every scope the response was recorded for.
    const replay = await call("PUT", `/v1/idp/users/${target}/roles`, old, { roles: ["driver"] }, key);
    expect(replay.status).toBe(422);
    expect(replay.body.type).toBe(`${TYPE}idempotency-mismatch`);
    // With users:write gone, refused before any replay.
    expect((await setRoles(dora, ["driver"], bea)).status).toBe(200);
    const gone = await call("PUT", `/v1/idp/users/${target}/roles`, old, { roles: ["driver"] }, key);
    expect(gone.status).toBe(403);
    expect(gone.body.requiredScope).toBe("olliefms:users:write");
  });

  it("cannot create or read a client, issue a link, disable a principal or enrol a device", async () => {
    const eve = await make("eve", ["owner"]);
    const victim = await make("vera", ["dispatcher"]);
    const old = await tokenFor(eve, ["owner"]);
    expect((await setRoles(eve, ["fleet_manager"], bea)).status).toBe(200);
    const client = await call("POST", "/v1/idp/clients", old, {
      name: "after demotion",
      redirectUris: ["https://app.example.com/cb"],
    });
    expect(client.status).toBe(403);
    expect(client.body.requiredScope).toBe("olliefms:system:admin");
    expect((await call("GET", "/v1/idp/clients", old)).status).toBe(403);
    // Down to a driver: none of users:write or devices:write is left.
    expect((await setRoles(eve, ["driver"], bea)).status).toBe(200);
    const link = await call("POST", `/v1/idp/users/${victim}/links`, old, { purpose: "password-reset" });
    expect(link.status).toBe(403);
    const disable = await call("POST", `/v1/principals/${victim}/disable`, old);
    expect(disable.status).toBe(403);
    expect(disable.body.requiredScope).toBe("olliefms:users:write");
    const enrol = await call("POST", "/v1/devices", old, { truckId: uuidv7(), name: "tablet" });
    expect(enrol.status).toBe(403);
  });
});

describe("a demoted fleet manager's old token", () => {
  it("cannot issue a link, disable a principal, enrol, rotate or revoke a device", async () => {
    const fay = await make("fay", ["fleet_manager"]);
    const victim = await make("vin", ["driver"]);
    const old = await tokenFor(fay, ["fleet_manager"]);
    // While it holds the role, the token works.
    const enrolled = await call("POST", "/v1/devices", old, { truckId: await seedTruck(t.db), name: "cab" });
    expect(enrolled.status).toBe(201);
    const deviceId = (enrolled.body.device as Json).id as string;
    expect((await setRoles(fay, ["driver"], bea)).status).toBe(200);

    const link = await call("POST", `/v1/idp/users/${victim}/links`, old, { purpose: "passkey-enrol" });
    expect(link.status).toBe(403);
    expect(link.body.requiredScope).toBe("olliefms:users:write");
    expect((await call("POST", `/v1/principals/${victim}/disable`, old)).status).toBe(403);
    const enrol = await call("POST", "/v1/devices", old, { truckId: uuidv7(), name: "tablet" });
    expect(enrol.status).toBe(403);
    expect(enrol.body.requiredScope).toBe("olliefms:devices:write");
    expect((await call("POST", `/v1/devices/${deviceId}/rotate-secret`, old)).status).toBe(403);
    expect((await call("POST", `/v1/devices/${deviceId}/revoke`, old)).status).toBe(403);
    // Reads stay the token's own until it expires.
    expect((await call("GET", "/v1/idp/users", old)).status).toBe(200);
  });

  it("a session needs nothing more: its scopes are its account's on every request", async () => {
    const gil = await make("gil", ["fleet_manager"]);
    const victim = await make("gus", ["driver"]);
    const session = (await accessTokenFor(t, "gil")).headers;
    expect((await setRoles(gil, ["driver"], bea)).status).toBe(200);
    const disable = await call("POST", `/v1/principals/${victim}/disable`, session);
    expect(disable.status).toBe(403);
    expect(disable.body.requiredScope).toBe("olliefms:users:write");
  });
});
