import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { setLimiterClock } from "../../src/auth/accountLimit.js";
import { setPasswordWorkDelay } from "../../src/auth/passwordWork.js";
import {
  deviceSessions,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { stallPasswordWork } from "../helpers/stallPasswordWork.js";

let t: TestApp;
let userId: string;
let headers: Record<string, string>;
beforeAll(async () => {
  t = await testApp();
  const u = await createUser(t, {
    username: "sam.driver",
    password: "correct horse battery",
    roles: ["driver"],
  });
  userId = u.id;
  // Enrolment requires a full session. A device row can still store scopes.
  headers = (await signInAs(t, "sam.driver", "correct horse battery")).headers;
});
afterAll(async () => {
  await t.stop();
});

const json = (body: unknown, h: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...h },
  body: JSON.stringify(body),
});

async function enrol(deviceName: string, pin: string) {
  const res = await t.app.request(
    "/v1/auth/device-sessions",
    json({ deviceName, platform: "android", pin }, headers),
  );
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceSessionId: string; deviceSecret: string };
}

const unlock = (deviceSessionId: string, deviceSecret: string, pin: string, ip = "127.0.0.1") =>
  t.app.request("/v1/auth/unlock", json({ deviceSessionId, deviceSecret, pin }), from(ip));

async function unlockToken(deviceSessionId: string, deviceSecret: string, pin: string) {
  const res = await unlock(deviceSessionId, deviceSecret, pin);
  expect(res.status).toBe(200);
  return ((await res.json()) as { token: string }).token;
}

const me = (token: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });

const betterAuthSession = async (token: string) =>
  (await t.app.request("/v1/auth/get-session", { headers: { authorization: `Bearer ${token}` } })).json();

const deviceRow = async (id: string) =>
  (await t.db.select().from(deviceSessions).where(eq(deviceSessions.id, id)))[0];

// The device backoff would otherwise pace these PIN strikes. The PIN
// counter is what this file is measuring.
async function releaseBackoff() {
  await t.db.execute(sql`update auth_failure set next_allowed_at = now() - interval '1 second'`);
}

beforeEach(async () => {
  await releaseBackoff();
});

describe("device sessions", () => {
  let deviceSessionId: string;
  let deviceSecret: string;

  it("enrols a device session with a PIN", async () => {
    const res = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "Sam's phone", platform: "android", pin: "4821" }, headers),
    );
    expect(res.status).toBe(201);
    ({ deviceSessionId, deviceSecret } = await res.json());
    expect(deviceSecret).toHaveLength(64);
  });

  it("unlocks with the PIN and keeps the scopes stored on the device", async () => {
    await t.db
      .update(deviceSessions)
      .set({ scopes: ["trips:read:self"] })
      .where(eq(deviceSessions.id, deviceSessionId));
    const res = await unlock(deviceSessionId, deviceSecret, "4821");
    expect(res.status).toBe(200);
    const body = await res.json();
    const me = await (
      await t.app.request("/v1/me", { headers: { authorization: `Bearer ${body.token}` } })
    ).json();
    expect(me).toMatchObject({ scopes: ["olliefms:trips:read:self"], scopedDown: true });
  });

  it("locks after five wrong PINs", async () => {
    for (let i = 0; i < 5; i++) {
      await releaseBackoff();
      expect((await unlock(deviceSessionId, deviceSecret, "0000")).status).toBe(401);
    }
    expect((await unlock(deviceSessionId, deviceSecret, "4821")).status).toBe(423);
  });

  it("lists and revokes credentials", async () => {
    const upper = userId.toUpperCase();
    const list = await (await t.app.request(`/v1/users/${upper}/credentials`, { headers })).json();
    expect(list.items).toEqual([
      expect.objectContaining({ id: deviceSessionId, kind: "device_session", name: "Sam's phone" }),
    ]);
    expect(
      (
        await t.app.request(`/v1/users/${upper}/credentials/${deviceSessionId}`, {
          method: "DELETE",
          headers,
        })
      ).status,
    ).toBe(204);
    expect((await unlock(deviceSessionId, deviceSecret, "4821")).status).toBe(401);
  });

  it("refuses enrolment without a PIN", async () => {
    const res = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "x", platform: "ios" }, headers),
    );
    expect(res.status).toBe(400);
  });

  it("refuses a passkey-only enrolment, which could never unlock", async () => {
    const res = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "x", platform: "ios", passkeyCredentialId: "cred-1" }, headers),
    );
    expect(res.status).toBe(400);
  });

  it("rejects a passkeyCredentialId the user does not own", async () => {
    const before = await t.db
      .select({ id: deviceSessions.id })
      .from(deviceSessions)
      .where(eq(deviceSessions.userId, userId));
    for (const passkeyCredentialId of ["cred-1", "00000000-0000-4000-8000-0000000000aa"]) {
      const res = await t.app.request(
        "/v1/auth/device-sessions",
        json({ deviceName: "x", platform: "ios", pin: "4821", passkeyCredentialId }, headers),
      );
      expect(res.status, passkeyCredentialId).toBe(400);
      expect(await res.json()).toMatchObject({
        type: "https://olliefms.org/problems/validation",
        detail: "passkeyCredentialId does not belong to this user",
      });
    }
    const after = await t.db
      .select({ id: deviceSessions.id })
      .from(deviceSessions)
      .where(eq(deviceSessions.userId, userId));
    expect(after).toEqual(before);
  });

  it("stores the owned passkey row id when enrol names one", async () => {
    const [pk] = await t.db
      .insert(passkeyTable)
      .values({
        publicKey: "pk",
        userId,
        credentialID: "cred-owned-by-sam",
        counter: 0,
        deviceType: "singleDevice",
        backedUp: false,
      })
      .returning({ id: passkeyTable.id });
    if (!pk) throw new Error("passkey fixture was not stored");
    const byCredential = await t.app.request(
      "/v1/auth/device-sessions",
      json(
        {
          deviceName: "with passkey",
          platform: "ios",
          pin: "4821",
          passkeyCredentialId: "cred-owned-by-sam",
        },
        headers,
      ),
    );
    expect(byCredential.status).toBe(201);
    const created = (await byCredential.json()) as { deviceSessionId: string };
    const [row] = await t.db
      .select({ passkeyId: deviceSessions.passkeyId })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, created.deviceSessionId));
    expect(row?.passkeyId).toBe(pk.id);
    const byId = await t.app.request(
      "/v1/auth/device-sessions",
      json(
        { deviceName: "with passkey id", platform: "web", pin: "4821", passkeyCredentialId: pk.id },
        headers,
      ),
    );
    expect(byId.status).toBe(201);
    const createdById = (await byId.json()) as { deviceSessionId: string };
    const [rowById] = await t.db
      .select({ passkeyId: deviceSessions.passkeyId })
      .from(deviceSessions)
      .where(eq(deviceSessions.id, createdById.deviceSessionId));
    expect(rowById?.passkeyId).toBe(pk.id);
  });
});

describe("unlock refuses inactive users", () => {
  it("401s an otherwise-correct PIN once the user is deactivated", async () => {
    const u = await createUser(t, {
      username: "izzy.inactive",
      password: "correct horse battery",
      roles: ["driver"],
    });
    const ih = (await signInAs(t, "izzy.inactive", "correct horse battery")).headers;
    const enrol = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "Izzy's phone", platform: "android", pin: "1357" }, ih),
    );
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol.json();
    await t.db.update(userTable).set({ status: "inactive" }).where(eq(userTable.id, u.id));
    expect((await unlock(dsId, secret, "1357")).status).toBe(401);
  });
});

describe("users:read scope on another user's credentials", () => {
  it("a dispatcher without users:read is forbidden", async () => {
    await createUser(t, {
      username: "diane.dispatch",
      password: "correct horse battery",
      roles: ["dispatcher"],
    });
    const dh = (await signInAs(t, "diane.dispatch", "correct horse battery")).headers;
    const res = await t.app.request(`/v1/users/${userId}/credentials`, { headers: dh });
    expect(res.status).toBe(403);
  });
  it("a dispatcher with users:read can list another user's credentials", async () => {
    await createUser(t, {
      username: "rita.dispatch",
      password: "correct horse battery",
      roles: ["dispatcher"],
      extraScopes: ["users:read"],
    });
    const rh = (await signInAs(t, "rita.dispatch", "correct horse battery")).headers;
    const res = await t.app.request(`/v1/users/${userId}/credentials`, { headers: rh });
    expect(res.status).toBe(200);
  });
});

describe("device session lockout escalates to revocation", () => {
  it("20 wrong PINs revoke the session; the correct PIN then stays 401", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's other phone", "9999");
    const token = await unlockToken(dsId, secret, "9999");
    expect((await me(token)).status).toBe(200);
    for (let batch = 1; batch <= 4; batch++) {
      for (let i = 0; i < 5; i++) {
        await releaseBackoff();
        expect((await unlock(dsId, secret, "0000")).status).toBe(401);
      }
      expect((await deviceRow(dsId))?.pinFailures).toBe(batch * 5);
      if (batch === 4) break;
      expect((await unlock(dsId, secret, "9999")).status).toBe(423);
      // Stands in for the 15-minute lock running out.
      await t.db
        .update(deviceSessions)
        .set({ lockedUntil: new Date(Date.now() - 1000) })
        .where(eq(deviceSessions.id, dsId));
    }
    expect((await deviceRow(dsId))?.revokedAt).not.toBeNull();
    expect((await me(token)).status).toBe(401);
    expect((await unlock(dsId, secret, "9999")).status).toBe(401);
    const list = await (await t.app.request(`/v1/users/${userId}/credentials`, { headers })).json();
    expect((list.items as Array<{ id: string }>).some((i) => i.id === dsId)).toBe(false);
  });
});

describe("revoking a device credential", () => {
  it("ends the sessions that device unlocked and no others", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's spare phone", "1234");
    const token = await unlockToken(dsId, secret, "1234");
    expect((await me(token)).status).toBe(200);
    expect(await betterAuthSession(token)).not.toBeNull();
    const del = await t.app.request(`/v1/users/${userId}/credentials/${dsId}`, { method: "DELETE", headers });
    expect(del.status).toBe(204);
    expect((await me(token)).status).toBe(401);
    // better-auth's own routes (get-session, passkey/*) look the session up
    // themselves, so it must be gone, not just refused by resolvePrincipal.
    expect(await betterAuthSession(token)).toBeNull();
    expect((await t.app.request("/v1/me", { headers })).status).toBe(200);
  });

  it("a retry on an already-revoked device still ends its sessions", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's half-revoked phone", "8642");
    const token = await unlockToken(dsId, secret, "8642");
    expect((await me(token)).status).toBe(200);
    await t.db.update(deviceSessions).set({ revokedAt: new Date() }).where(eq(deviceSessions.id, dsId));
    expect((await me(token)).status).toBe(401);
    const stillThere = await t.db.select().from(sessionTable).where(eq(sessionTable.token, token));
    expect(stillThere).toHaveLength(1);
    const del = await t.app.request(`/v1/users/${userId}/credentials/${dsId}`, { method: "DELETE", headers });
    expect(del.status).toBe(204);
    expect((await me(token)).status).toBe(401);
    expect(await betterAuthSession(token)).toBeNull();
  });

  it("drops the session of an unlock that races the revoke", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's old phone", "1357");
    const sessionCount = async () =>
      (await t.db.select().from(sessionTable).where(eq(sessionTable.userId, userId))).length;
    const before = await sessionCount();
    // Revokes the device as the unlock inserts its session, the moment where a
    // concurrent revoke's sweep can run before the session is tagged.
    await t.pool.query(`
      CREATE FUNCTION test_revoke_device() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN UPDATE device_sessions SET revoked_at = now() WHERE id = '${dsId}'; RETURN NEW; END $$;
      CREATE TRIGGER test_revoke_device AFTER INSERT ON session
        FOR EACH ROW EXECUTE FUNCTION test_revoke_device();`);
    try {
      expect((await unlock(dsId, secret, "1357")).status).toBe(401);
    } finally {
      await t.pool.query("DROP TRIGGER test_revoke_device ON session; DROP FUNCTION test_revoke_device();");
    }
    expect(await sessionCount()).toBe(before);
  });
});

describe("parallel unlock attempts", () => {
  it("40 wrong PINs at once record one failure and refuse the rest", async () => {
    const release = stallPasswordWork();
    try {
      const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's tablet", "2468");
      const wrong = async (i: number) => (await unlock(dsId, secret, "0000", `198.18.0.${i}`)).status;
      const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => wrong(i)));
      const tally: Record<number, number> = {};
      for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const row = await deviceRow(dsId);
      expect(row?.pinFailures).toBe(1);
      expect(row?.lockedUntil).toBeNull();
      expect(row?.revokedAt).toBeNull();
    } finally {
      release();
    }
  });

  it("40 wrong PINs at once record one failure when the burst outlasts the first wait", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's slow tablet", "2468");
    const frozen = new Date();
    setLimiterClock(() => frozen);
    setPasswordWorkDelay(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    try {
      const statuses = await Promise.all(
        Array.from(
          { length: 40 },
          async (_, i) => (await unlock(dsId, secret, "0000", `198.18.3.${i}`)).status,
        ),
      );
      const tally: Record<number, number> = {};
      for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const row = await deviceRow(dsId);
      expect(row?.pinFailures).toBe(1);
      expect(row?.lockedUntil).toBeNull();
      expect(row?.revokedAt).toBeNull();
    } finally {
      setPasswordWorkDelay(undefined);
      setLimiterClock(undefined);
    }
  });
});

describe("unlock throttling", () => {
  it("does not spend unlock attempts on a response that never read the PIN", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's locked phone", "2580");
    for (let i = 0; i < 5; i++) {
      await releaseBackoff();
      expect((await unlock(dsId, secret, "0000")).status).toBe(401);
    }
    expect((await deviceRow(dsId))?.pinFailures).toBe(5);
    for (let i = 0; i < 5; i++) expect((await unlock(dsId, secret, "2580")).status).toBe(423);
    expect((await deviceRow(dsId))?.pinFailures).toBe(5);
    await t.db
      .update(deviceSessions)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(deviceSessions.id, dsId));
    await releaseBackoff();
    expect((await unlock(dsId, secret, "2580")).status).toBe(200);
    expect((await unlock(dsId, secret, "2580")).status).toBe(200);
  });

  it("counts only failed PIN attempts, and a success clears the backoff", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's work phone", "1470");
    for (let i = 0; i < 4; i++) {
      await releaseBackoff();
      expect((await unlock(dsId, secret, "0000")).status).toBe(401);
    }
    expect((await deviceRow(dsId))?.pinFailures).toBe(4);
    await releaseBackoff();
    expect((await unlock(dsId, secret, "1470")).status).toBe(200);
    expect((await deviceRow(dsId))?.pinFailures).toBe(0);
    expect((await unlock(dsId, secret, "1470")).status).toBe(200);
    expect((await unlock(dsId, secret, "0000")).status).toBe(401);
    expect((await unlock(dsId, secret, "1470")).status).toBe(429);
  });

  it("a wrong device secret does not lock out the owner's PIN", async () => {
    const { deviceSessionId, deviceSecret } = await enrol("Sam's attacked phone", "4321");
    for (let i = 0; i < 20; i++) {
      const res = await unlock(deviceSessionId, "f".repeat(64), "0000");
      expect(res.status).toBe(401);
    }
    expect((await unlock(deviceSessionId, deviceSecret, "4321")).status).toBe(200);
  });
});
