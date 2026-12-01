import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { session as sessionTable, user as userTable } from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

// Loopback addresses: no usable client network, so the sign-in limiter keys on
// the identifier alone (src/idp/LIMITER.md), which is what these tests count.
const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

type PasswordApi = {
  hash: (password: string) => Promise<string>;
  verify: (input: { hash: string; password: string }) => Promise<boolean>;
};

function watchPassword(api: PasswordApi) {
  const origHash = api.hash.bind(api);
  const origVerify = api.verify.bind(api);
  let hashes = 0;
  let verifies = 0;
  api.hash = async (password: string) => {
    hashes += 1;
    return origHash(password);
  };
  api.verify = async (input: { hash: string; password: string }) => {
    verifies += 1;
    return origVerify(input);
  };
  return {
    hashes: () => hashes,
    verifies: () => verifies,
    reset: () => {
      hashes = 0;
      verifies = 0;
    },
    restore: () => {
      api.hash = origHash;
      api.verify = origVerify;
    },
  };
}

const post = (path: string, body: Record<string, unknown>, ip: string) =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    from(ip),
  );

const failureCount = async (key: string) => {
  const result = (await t.db.execute(sql`select failures from auth_failure where key = ${key}`)) as {
    rows: Array<{ failures: number }>;
  };
  return result.rows[0]?.failures ?? null;
};

const sessionTokens = async (userId: string) =>
  (await t.db.select({ token: sessionTable.token }).from(sessionTable).where(eq(sessionTable.userId, userId)))
    .map((row) => row.token)
    .sort();

describe("password sign-in and get-session honor user.status", () => {
  it("rejects a non-active user with the same work and body as a wrong password", async () => {
    await createUser(t, { username: "r10.active", password: PASSWORD, roles: ["driver"] });
    await createUser(t, { username: "r10.forward", password: PASSWORD, roles: ["driver"] });
    const inactive = await createUser(t, { username: "r10.inactive", password: PASSWORD, roles: ["owner"] });
    const disabled = await createUser(t, {
      username: "r10.disabled",
      email: "r10.disabled@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    await t.db.update(userTable).set({ status: "inactive" }).where(eq(userTable.id, inactive.id));
    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.id, disabled.id));

    const ctx = await t.auth.$context;
    const watched = watchPassword(ctx.password as unknown as PasswordApi);
    try {
      watched.reset();
      const wrong = await post(
        "/v1/auth/sign-in",
        { username: "r10.active", password: "nope" },
        "127.51.100.10",
      );
      const wrongOps = { hashes: watched.hashes(), verifies: watched.verifies() };
      watched.reset();
      const direct = await post(
        "/v1/auth/sign-in",
        { username: "r10.inactive", password: PASSWORD },
        "127.51.100.11",
      );
      expect(direct.status).toBe(401);
      expect(await direct.json()).toEqual(await wrong.json());
      expect({ hashes: watched.hashes(), verifies: watched.verifies() }).toEqual(wrongOps);
      expect(wrongOps).toEqual({ hashes: 0, verifies: 1 });
      expect(Number(await failureCount("name:r10.inactive"))).toBe(1);
      expect(await sessionTokens(inactive.id)).toEqual([]);

      watched.reset();
      const wrongName = await post(
        "/v1/auth/sign-in/username",
        { username: "r10.forward", password: "nope" },
        "127.51.100.12",
      );
      const wrongNameBody = await wrongName.json();
      const wrongNameOps = { hashes: watched.hashes(), verifies: watched.verifies() };
      watched.reset();
      const before = await sessionTokens(disabled.id);
      const forwarded = await post(
        "/v1/auth/sign-in/username",
        { username: "r10.disabled", password: PASSWORD },
        "127.51.100.13",
      );
      expect(forwarded.status).toBe(wrongName.status);
      expect(await forwarded.json()).toEqual(wrongNameBody);
      expect(forwarded.headers.get("set-auth-token")).toBeNull();
      expect({ hashes: watched.hashes(), verifies: watched.verifies() }).toEqual(wrongNameOps);
      expect(wrongNameOps.verifies).toBe(1);
      expect(Number(await failureCount("name:r10.disabled"))).toBe(1);
      expect(await sessionTokens(disabled.id)).toEqual(before);

      watched.reset();
      const wrongMail = await post(
        "/v1/auth/sign-in/email",
        { email: "r10.active@local.invalid", password: "nope" },
        "127.51.100.14",
      );
      const wrongMailBody = await wrongMail.json();
      const wrongMailOps = { hashes: watched.hashes(), verifies: watched.verifies() };
      watched.reset();
      const mail = await post(
        "/v1/auth/sign-in/email",
        { email: "r10.disabled@example.test", password: PASSWORD },
        "127.51.100.15",
      );
      expect(mail.status).toBe(wrongMail.status);
      expect(await mail.json()).toEqual(wrongMailBody);
      expect(mail.headers.get("set-auth-token")).toBeNull();
      expect({ hashes: watched.hashes(), verifies: watched.verifies() }).toEqual(wrongMailOps);
      expect(Number(await failureCount("mail:r10.disabled@example.test"))).toBe(1);
      expect(await sessionTokens(disabled.id)).toEqual(before);
    } finally {
      watched.restore();
    }
  });

  it("get-session returns the signed-out body while the user is not active", async () => {
    const user = await createUser(t, { username: "r10.session", password: PASSWORD, roles: ["driver"] });
    const { token, headers } = await signInAs(t, "r10.session", PASSWORD);
    const live = await t.app.request("/v1/auth/get-session", { headers });
    expect(live.status).toBe(200);
    expect(await live.json()).not.toBeNull();

    await t.db.update(userTable).set({ status: "inactive" }).where(eq(userTable.id, user.id));
    const hidden = await t.app.request("/v1/auth/get-session", { headers });
    expect(hidden.status).toBe(200);
    expect(await hidden.json()).toBeNull();
    expect((await t.app.request("/v1/me", { headers })).status).toBe(401);

    await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, user.id));
    const back = await t.app.request("/v1/auth/get-session", { headers });
    expect(await back.json()).not.toBeNull();
    expect((await t.app.request("/v1/me", { headers })).status).toBe(200);
    expect(token).toBeTypeOf("string");
  });
});
