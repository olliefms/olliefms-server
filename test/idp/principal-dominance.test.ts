import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { passkey as passkeyTable, principal as principalTable } from "../../src/db/schema/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import type { Role } from "../../src/idp/roles.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";
import { accessTokenFor } from "../helpers/tokens.js";

// /v1/principals/{id}/disable|enable and the user credential routes judge a
// built-in account as /v1/idp/users does: the caller covers every scope the
// account holds (src/policy/accounts.ts). users:write alone is not enough to
// reach an account that holds more than the caller.

const TYPE = "https://olliefms.org/problems/";

let t: TestApp;

type Json = Record<string, unknown>;

async function call(method: string, path: string, headers: Record<string, string>) {
  const res = await t.app.request(path, { method, headers });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

async function person(username: string, roles: Role[], extraScopes?: Scope[]) {
  const { id } = await createUser(t, {
    username,
    password: SECRETS.first,
    roles,
    ...(extraScopes ? { extraScopes } : {}),
  });
  return { id, headers: (await accessTokenFor(t, username)).headers };
}

async function passkeyOf(userId: string) {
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

const statusOf = async (id: string) =>
  (
    await t.db.select({ status: principalTable.status }).from(principalTable).where(eq(principalTable.id, id))
  )[0]?.status;

let owner: Awaited<ReturnType<typeof person>>;
let fleet: Awaited<ReturnType<typeof person>>;
let dispatcher: Awaited<ReturnType<typeof person>>;

beforeAll(async () => {
  t = await testApp();
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  owner = await person("olga", ["owner"]);
  fleet = await person("fred", ["fleet_manager"]);
  dispatcher = await person("dina", ["dispatcher"], [SCOPE.usersRead, SCOPE.usersWrite]);
});
afterAll(async () => {
  await t.stop();
});

describe("principal disable and enable", () => {
  it("refuse a token narrowed to users:write on an account it does not cover", async () => {
    const kit = oauthKit(t);
    const client = await kit.client({ authMethod: "none", firstParty: true });
    const narrowed = await kit.codeFlow({
      cookie: kit.idpCookie(await kit.issueSession(owner.id)),
      clientId: client.clientId,
      scope: "olliefms:users:read olliefms:users:write",
    });
    const headers = { authorization: `Bearer ${narrowed.access_token}` };
    // The admin API refuses it, and so does the principal route.
    expect((await call("POST", `/v1/idp/users/${fleet.id}/disable`, headers)).status).toBe(403);
    const res = await call("POST", `/v1/principals/${fleet.id}/disable`, headers);
    expect(res.status).toBe(403);
    expect(res.body.type).toBe(`${TYPE}insufficient_scope`);
    expect(await statusOf(fleet.id)).toBe("active");
  });

  it("refuse a dispatcher holding users:write as an extra scope, both ways", async () => {
    const res = await call("POST", `/v1/principals/${fleet.id}/disable`, dispatcher.headers);
    expect(res.status).toBe(403);
    expect(res.body.type).toBe(`${TYPE}insufficient_scope`);
    expect(await statusOf(fleet.id)).toBe("active");
    // Disabled by someone who covers it, it is not enabled by the dispatcher either.
    expect((await call("POST", `/v1/principals/${fleet.id}/disable`, owner.headers)).status).toBe(200);
    expect((await call("POST", `/v1/principals/${fleet.id}/enable`, dispatcher.headers)).status).toBe(403);
    expect((await call("POST", `/v1/principals/${fleet.id}/enable`, owner.headers)).status).toBe(200);
    // Another dispatcher it covers, it may disable and enable.
    const peer = await person("dex", ["dispatcher"]);
    expect((await call("POST", `/v1/principals/${peer.id}/disable`, dispatcher.headers)).status).toBe(200);
    expect((await call("POST", `/v1/principals/${peer.id}/enable`, dispatcher.headers)).status).toBe(200);
  });
});

describe("removing a user's credential", () => {
  it("refuses an account the caller does not cover, its own included", async () => {
    fleet.headers = (await accessTokenFor(t, "fred")).headers;
    const theirs = await passkeyOf(fleet.id);
    const res = await call("DELETE", `/v1/users/${fleet.id}/credentials/${theirs}`, dispatcher.headers);
    expect(res.status).toBe(403);
    expect(res.body.type).toBe(`${TYPE}insufficient_scope`);
    const own = await passkeyOf(dispatcher.id);
    expect(
      (await call("DELETE", `/v1/users/${dispatcher.id}/credentials/${own}`, dispatcher.headers)).status,
    ).toBe(204);
    // A user's own account needs the scope too: a driver asks an administrator.
    const driver = await person("dree", ["driver"]);
    const drivers = await passkeyOf(driver.id);
    const self = await call("DELETE", `/v1/users/${driver.id}/credentials/${drivers}`, driver.headers);
    expect(self.status).toBe(403);
    expect(self.body).toMatchObject({
      type: `${TYPE}insufficient_scope`,
      requiredScope: "olliefms:users:write",
    });
    expect((await call("DELETE", `/v1/users/${fleet.id}/credentials/${theirs}`, owner.headers)).status).toBe(
      204,
    );
  });
});
