import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const post = (path: string, body: unknown, ip = "203.0.113.10") =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
    from(ip),
  );

const direct = (username: string, password: string, ip?: string) =>
  post("/v1/auth/sign-in", { username, password }, ip);

async function failureCount(key: string): Promise<number | null> {
  const result = await t.db.execute(sql`select failures from auth_failure where key = ${key}`);
  const rows = (result as { rows?: Array<{ failures?: unknown }> }).rows;
  if (!rows?.length) return null;
  return Number(rows[0]?.failures);
}

describe("unlock limiter key", () => {
  it("keeps a password failure from blocking unlock", async () => {
    await createUser(t, { username: "m1.driver", password: PASSWORD, roles: ["driver"] });
    const signedIn = await direct("m1.driver", PASSWORD, "203.0.113.1");
    expect(signedIn.status).toBe(200);
    const { token } = (await signedIn.json()) as { token: string };
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: "tablet", platform: "android", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };
    expect((await direct("m1.driver", "nope", "203.0.113.2")).status).toBe(401);
    const unlocked = await post(
      "/v1/auth/unlock",
      { deviceSessionId, deviceSecret, pin: "4821" },
      "203.0.113.3",
    );
    expect(unlocked.status).toBe(200);
    expect(await failureCount("name:m1.driver")).toBe(1);
    expect(await failureCount(`dev:${deviceSessionId}`)).toBeNull();
  });

  it("keeps a PIN failure from blocking sign-in", async () => {
    await createUser(t, { username: "m1.pin", password: PASSWORD, roles: ["driver"] });
    const signedIn = await direct("m1.pin", PASSWORD, "203.0.113.4");
    expect(signedIn.status).toBe(200);
    const { token } = (await signedIn.json()) as { token: string };
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: "tablet", platform: "android", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };
    expect(
      (await post("/v1/auth/unlock", { deviceSessionId, deviceSecret, pin: "0000" }, "203.0.113.5")).status,
    ).toBe(401);
    expect((await direct("m1.pin", PASSWORD, "203.0.113.6")).status).toBe(200);
    expect(await failureCount(`dev:${deviceSessionId}`)).toBe(1);
  });
});

describe("sign-in limiter key", () => {
  async function attempt(path: string, body: unknown, ip: string) {
    const res = await post(path, body, ip);
    return { status: res.status, body: await res.json() };
  }

  it("answers an email failure then a username attempt the same for a real account and an unknown one", async () => {
    await createUser(t, {
      username: "m2.real",
      email: "m2.real@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    const pair = async (email: string, username: string, ip: string) => [
      await attempt("/v1/auth/sign-in/email", { email, password: "x" }, ip),
      await attempt("/v1/auth/sign-in", { username, password: "x" }, `${ip}.2`),
    ];
    const real = await pair("m2.real@example.test", "m2.real", "203.0.113.20");
    const unknown = await pair("m2.ghost@example.test", "m2.ghost", "203.0.113.21");
    expect(real).toEqual(unknown);
    expect(real.map((step) => step.status)).toEqual([401, 401]);
  });

  it("gives a real username and an unknown username the same status sequence", async () => {
    await createUser(t, { username: "m2.run", password: PASSWORD, roles: ["owner"] });
    const run = async (username: string, ip: string) => {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await direct(username, "x", `${ip}.${i}`)).status);
      return statuses;
    };
    const real = await run("m2.run", "203.0.113.30");
    const unknown = await run("m2.nobody", "203.0.113.31");
    expect(real).toEqual(unknown);
    expect(real).toEqual([401, 429, 429]);
    expect(await failureCount("name:m2.run")).toBe(1);
    expect(await failureCount("name:m2.nobody")).toBe(1);
  });
});

describe("revoke before the limiter", () => {
  it("revokes a device already at 20 PIN failures while the limiter row is inside its wait", async () => {
    const user = await createUser(t, { username: "m7.driver", password: PASSWORD, roles: ["driver"] });
    const signedIn = await direct("m7.driver", PASSWORD, "203.0.113.60");
    expect(signedIn.status).toBe(200);
    const { token } = (await signedIn.json()) as { token: string };
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: "tablet", platform: "android", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };
    const unlocked = await post(
      "/v1/auth/unlock",
      { deviceSessionId, deviceSecret, pin: "4821" },
      "203.0.113.61",
    );
    expect(unlocked.status).toBe(200);
    const deviceToken = ((await unlocked.json()) as { token: string }).token;
    const me = (bearer: string) =>
      t.app.request("/v1/me", { headers: { authorization: `Bearer ${bearer}` } });
    expect((await me(deviceToken)).status).toBe(200);
    await t.db.execute(sql`
      update device_sessions set pin_failures = 20, locked_until = null where id = ${deviceSessionId}
    `);
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at) values
        (${`acct:${user.id}`}, 11, now() + interval '900 seconds'),
        (${`dev:${deviceSessionId}`}, 11, now() + interval '900 seconds'),
        ('name:m7.driver', 11, now() + interval '900 seconds')
    `);
    const again = await post(
      "/v1/auth/unlock",
      { deviceSessionId, deviceSecret, pin: "0000" },
      "203.0.113.62",
    );
    expect(again.status).toBe(401);
    const revoked = await t.db.execute(
      sql`select revoked_at from device_sessions where id = ${deviceSessionId}`,
    );
    expect((revoked as { rows?: Array<{ revoked_at?: unknown }> }).rows?.[0]?.revoked_at).toBeTruthy();
    expect((await me(deviceToken)).status).toBe(401);
    const sessions = await t.db.execute(
      sql`select count(*)::int as n from session where token = ${deviceToken}`,
    );
    expect(Number((sessions as { rows?: Array<{ n?: unknown }> }).rows?.[0]?.n)).toBe(0);
  });
});

describe("forwarded username password work", () => {
  it("does one hash or verify for a passwordless account, an unknown name, and a wrong password", async () => {
    await createUser(t, { username: "m4.nopass", password: "", roles: ["driver"] });
    await createUser(t, { username: "m4.haspass", password: PASSWORD, roles: ["driver"] });
    const ctx = await t.auth.$context;
    const passwordApi = ctx.password as unknown as {
      hash: (password: string) => Promise<string>;
      verify: (input: { hash: string; password: string }) => Promise<boolean>;
    };
    const origHash = passwordApi.hash.bind(passwordApi);
    const origVerify = passwordApi.verify.bind(passwordApi);
    let hashes = 0;
    let verifies = 0;
    passwordApi.hash = async (password: string) => {
      hashes += 1;
      return origHash(password);
    };
    passwordApi.verify = async (input: { hash: string; password: string }) => {
      verifies += 1;
      return origVerify(input);
    };
    const once = async (username: string, ip: string) => {
      hashes = 0;
      verifies = 0;
      const res = await post("/v1/auth/sign-in/username", { username, password: "guess" }, ip);
      return { status: res.status, ops: hashes + verifies };
    };
    try {
      const nopass = await once("m4.nopass", "203.0.113.50");
      const unknown = await once("m4.nobody", "203.0.113.51");
      const wrong = await once("m4.haspass", "203.0.113.52");
      expect(nopass.status).toBe(401);
      expect(unknown.status).toBe(401);
      expect(wrong.status).toBe(401);
      expect(nopass.ops).toBe(1);
      expect(unknown.ops).toBe(nopass.ops);
      expect(wrong.ops).toBe(nopass.ops);
    } finally {
      passwordApi.hash = origHash;
      passwordApi.verify = origVerify;
    }
  });
});

describe("AUTH_LOCAL_SIGNIN false", () => {
  let off: TestApp;
  beforeAll(async () => {
    off = await testApp({ AUTH_LOCAL_SIGNIN: "false" });
  });
  afterAll(async () => {
    await off.stop();
  });

  const send = (path: string, body: unknown) =>
    off.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("refuses every password route with the same problem and writes no limiter row", async () => {
    await createUser(off, {
      username: "m5.local",
      email: "m5.local@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    const direct = await send("/v1/auth/sign-in", { username: "m5.local", password: PASSWORD });
    const wrong = await send("/v1/auth/sign-in", { username: "m5.local", password: "nope" });
    const username = await send("/v1/auth/sign-in/username", { username: "m5.local", password: PASSWORD });
    const email = await send("/v1/auth/sign-in/email", {
      email: "m5.local@example.test",
      password: PASSWORD,
    });
    const problem = {
      type: "https://olliefms.org/problems/local-sign-in-disabled",
      title: "Local Sign-In Disabled",
      status: 403,
      detail: "Password sign-in is disabled",
    };
    expect(direct.status).toBe(403);
    expect(await direct.json()).toEqual(problem);
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual(problem);
    expect(username.status).toBe(403);
    expect(await username.json()).toEqual(problem);
    expect(email.status).toBe(403);
    expect(await email.json()).toEqual(problem);
    const count = await off.db.execute(sql`select count(*)::int as n from auth_failure`);
    expect(Number((count as { rows?: Array<{ n?: unknown }> }).rows?.[0]?.n)).toBe(0);
    const passkey = await send("/v1/auth/passkey/generate-authenticate-options", {});
    if (passkey.status === 403) {
      const body = (await passkey.json()) as { type?: string };
      expect(body.type).not.toBe(problem.type);
    }
  });
});

describe("auth_failure retention", () => {
  it("does not key an email longer than 254 characters", async () => {
    const email = `${"c".repeat(300)}@example.test`;
    const first = await post("/v1/auth/sign-in/email", { email, password: "guess" }, "203.0.113.40");
    const second = await post("/v1/auth/sign-in/email", { email, password: "guess" }, "203.0.113.41");
    expect(second.status).toBe(first.status);
    expect(second.status).not.toBe(429);
    expect(await failureCount(`mail:${email}`)).toBeNull();
  });

  it("prunes rows whose wait ended more than a day ago, and only a bounded batch", async () => {
    for (let i = 0; i < 40; i++) {
      await t.db.execute(sql`
        insert into auth_failure (key, failures, next_allowed_at)
        values (${`name:m3.old.${i}`}, 1, now() - interval '2 days')
      `);
    }
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at)
      values ('name:m3.recent', 1, now() - interval '23 hours')
    `);
    await createUser(t, { username: "m3.trigger", password: PASSWORD, roles: ["owner"] });
    expect((await direct("m3.trigger", "x", "203.0.113.42")).status).toBe(401);
    const oldLeft = await t.db.execute(
      sql`select count(*)::int as n from auth_failure where key like 'name:m3.old.%'`,
    );
    const left = Number((oldLeft as { rows?: Array<{ n?: unknown }> }).rows?.[0]?.n);
    expect(left).toBe(8);
    expect(await failureCount("name:m3.recent")).toBe(1);
    expect(await failureCount("name:m3.trigger")).toBe(1);
  });

  it("indexes next_allowed_at", async () => {
    const result = await t.db.execute(sql`
      select indexname from pg_indexes
      where tablename = 'auth_failure' and indexdef ilike '%next_allowed_at%'
    `);
    const rows = (result as { rows?: unknown[] }).rows ?? [];
    expect(rows.length).toBe(1);
  });
});
