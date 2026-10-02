import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deviceSessions, session as sessionTable, user as userTable } from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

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
  headers = (await signInAs(t, "sam.driver", "correct horse battery", ["driver"])).headers;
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

  it("unlocks with the PIN and keeps the narrowed roles", async () => {
    const res = await unlock(deviceSessionId, deviceSecret, "4821");
    expect(res.status).toBe(200);
    const body = await res.json();
    const me = await (
      await t.app.request("/v1/me", { headers: { authorization: `Bearer ${body.token}` } })
    ).json();
    expect(me).toMatchObject({ roles: ["driver"], scopedDown: true });
  });

  it("locks after five wrong PINs", async () => {
    for (let i = 0; i < 5; i++) {
      expect((await unlock(deviceSessionId, deviceSecret, "0000")).status).toBe(401);
    }
    expect((await unlock(deviceSessionId, deviceSecret, "4821")).status).toBe(423);
  });

  it("lists and revokes credentials", async () => {
    const list = await (await t.app.request(`/v1/users/${userId}/credentials`, { headers })).json();
    expect(list.items).toEqual([
      expect.objectContaining({ id: deviceSessionId, kind: "device_session", name: "Sam's phone" }),
    ]);
    expect(
      (
        await t.app.request(`/v1/users/${userId}/credentials/${deviceSessionId}`, {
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
      // The limiter's window doesn't follow the faked lock expiry below, so each
      // batch comes from its own address to stay under the per-address limit.
      const ip = `198.51.100.${batch}`;
      for (let i = 0; i < 5; i++) expect((await unlock(dsId, secret, "0000", ip)).status).toBe(401);
      expect((await deviceRow(dsId))?.pinFailures).toBe(batch * 5);
      if (batch === 4) break;
      expect((await unlock(dsId, secret, "9999", ip)).status).toBe(423);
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
    expect((await me(token)).status).toBe(200);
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
  it("40 wrong PINs at once lock after exactly five failures", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's tablet", "2468");
    // From 40 addresses, so the row lock, not the per-address limit, does the work.
    const wrong = async (i: number) => (await unlock(dsId, secret, "0000", `198.18.0.${i}`)).status;
    const statuses = await Promise.all(Array.from({ length: 40 }, (_, i) => wrong(i)));
    const tally: Record<number, number> = {};
    for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
    expect(tally).toEqual({ 401: 5, 423: 35 });
    const row = await deviceRow(dsId);
    expect(row?.pinFailures).toBe(5);
    expect(row?.lockedUntil?.getTime()).toBeGreaterThan(Date.now());
    expect(row?.revokedAt).toBeNull();
    expect((await unlock(dsId, secret, "2468")).status).toBe(423);
  });
});

describe("unlock throttling", () => {
  it("refuses junk unlocks from an address after 30 failures, before any bcrypt work", async () => {
    const junk = () => unlock(randomUUID(), "f".repeat(64), "0000", "203.0.113.30");
    const compare = vi.spyOn(bcrypt, "compare");
    try {
      for (let i = 0; i < 30; i++) expect((await junk()).status).toBe(401);
      expect(compare).toHaveBeenCalledTimes(30);
      compare.mockClear();
      for (let i = 0; i < 10; i++) expect((await junk()).status).toBe(429);
      expect(compare).not.toHaveBeenCalled();
    } finally {
      compare.mockRestore();
    }
  });

  it("does not spend unlock attempts on a response that never read the PIN", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's locked phone", "2580");
    for (let i = 0; i < 5; i++) expect((await unlock(dsId, secret, "0000", "203.0.113.90")).status).toBe(401);
    for (let i = 0; i < 5; i++) expect((await unlock(dsId, secret, "2580", "203.0.113.90")).status).toBe(423);
    await t.db
      .update(deviceSessions)
      .set({ lockedUntil: new Date(Date.now() - 1000) })
      .where(eq(deviceSessions.id, dsId));
    expect((await unlock(dsId, secret, "2580", "203.0.113.90")).status).toBe(200);
    expect((await unlock(dsId, secret, "2580", "203.0.113.91")).status).toBe(200);
  });

  it("counts only failed PIN attempts, and a success does not keep its slot", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's work phone", "1470");
    for (let i = 0; i < 4; i++) expect((await unlock(dsId, secret, "0000", "203.0.113.31")).status).toBe(401);
    expect((await unlock(dsId, secret, "1470", "203.0.113.31")).status).toBe(200);
    expect((await unlock(dsId, secret, "1470", "203.0.113.31")).status).toBe(200);
    expect((await unlock(dsId, secret, "1470", "203.0.113.32")).status).toBe(200);
  });

  it("groups IPv6 unlock limits by /64 and treats an IPv4-mapped address as IPv4", async () => {
    const junk = (ip: string) => unlock(randomUUID(), "0".repeat(64), "1234", ip);
    let accepted = 0;
    for (let host = 1; host <= 4; host++) {
      const ip = `2001:db8:abcd:12::${host.toString(16)}`;
      for (let i = 0; i < 31; i++) {
        const status = (await junk(ip)).status;
        if (status === 401) accepted++;
        else expect(status).toBe(429);
      }
    }
    expect(accepted).toBe(30);
    expect((await junk("2001:db8:abcd:99::1")).status).toBe(401);
    for (let i = 0; i < 30; i++) expect((await junk("::ffff:203.0.113.60")).status).toBe(401);
    expect((await junk("203.0.113.60")).status).toBe(429);
    expect((await junk("203.0.113.61")).status).toBe(401);
  }, 120_000);

  it("a wrong device secret does not lock out the owner's PIN", async () => {
    const { deviceSessionId, deviceSecret } = await enrol("Sam's attacked phone", "4321");
    for (let i = 0; i < 100; i++) {
      const res = await unlock(
        deviceSessionId,
        "f".repeat(64),
        "0000",
        `10.7.${Math.floor(i / 10)}.${100 + (i % 10)}`,
      );
      expect(res.status).toBe(401);
    }
    expect((await unlock(deviceSessionId, deviceSecret, "4321", "192.0.2.77")).status).toBe(200);
  }, 120_000);

  it("locked unlocks past the in-flight cap do not exhaust the pool", async () => {
    const { deviceSessionId: dsId, deviceSecret: secret } = await enrol("Sam's pooled phone", "9753");
    for (let i = 0; i < 5; i++)
      expect((await unlock(dsId, secret, "0000", `10.11.0.${i + 1}`)).status).toBe(401);
    const client = await t.pool.connect();
    let pending: Promise<number[]> | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT id FROM device_sessions WHERE id = $1 FOR UPDATE", [dsId]);
      pending = Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          Promise.resolve(unlock(dsId, secret, "9753", `10.12.0.${i + 1}`)).then((res) => res.status),
        ),
      );
      await new Promise((r) => setTimeout(r, 300));
      const probe = await Promise.race([
        t.pool.query("select 1").then(() => "ok" as const),
        new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 500)),
      ]);
      expect(probe).toBe("ok");
      expect(t.pool.waitingCount).toBe(0);
    } finally {
      await client.query("ROLLBACK");
      client.release();
      if (pending) await pending;
    }
  });
});
