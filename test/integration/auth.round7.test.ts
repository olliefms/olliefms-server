import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { setBeforeChargeLock, setChargePrune, setLimiterClock } from "../../src/auth/accountLimit.js";
import { setPasswordWorkDelay } from "../../src/auth/passwordWork.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { stallPasswordWork } from "../helpers/stallPasswordWork.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});
afterEach(() => {
  setChargePrune(undefined);
  setBeforeChargeLock(undefined);
  setLimiterClock(undefined);
  setPasswordWorkDelay(undefined);
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function arrivedGate(parties: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= parties) open();
    await Promise.race([opened, sleep(8000)]);
  };
}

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

const rows = async (query: ReturnType<typeof sql>) =>
  ((await t.db.execute(query)) as { rows: Record<string, unknown>[] }).rows;

async function enrol(username: string) {
  await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
  const signedIn = await post("/v1/auth/sign-in", { username, password: PASSWORD });
  expect(signedIn.status).toBe(200);
  const { token } = (await signedIn.json()) as { token: string };
  const res = await t.app.request("/v1/auth/device-sessions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ deviceName: "tablet", platform: "android", pin: "4821" }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { deviceSessionId: string; deviceSecret: string };
}

function variant(id: string, n: number): string {
  let bit = 0;
  return [...id]
    .map((ch) => {
      if (!/[a-f]/.test(ch)) return ch;
      const up = (n >> bit++) & 1;
      return up ? ch.toUpperCase() : ch;
    })
    .join("");
}

describe("device failure key", () => {
  it("shares one dev row between a lower-case id and an upper-case id", async () => {
    const { deviceSessionId, deviceSecret } = await enrol("r7.key.seq");
    const lower = await post("/v1/auth/unlock", { deviceSessionId, deviceSecret, pin: "0000" });
    const upper = await post("/v1/auth/unlock", {
      deviceSessionId: deviceSessionId.toUpperCase(),
      deviceSecret,
      pin: "0001",
    });
    const again = await post("/v1/auth/unlock", { deviceSessionId, deviceSecret, pin: "0002" });
    const keys = await rows(
      sql`select key, failures from auth_failure where lower(key) = ${`dev:${deviceSessionId}`} order by key`,
    );
    expect([lower.status, upper.status, again.status]).toEqual([401, 429, 429]);
    expect(keys).toEqual([{ key: `dev:${deviceSessionId}`, failures: 1 }]);
  });

  it("deletes the stored dev row when the correct PIN uses another spelling", async () => {
    const { deviceSessionId, deviceSecret } = await enrol("r7.key.reset");
    expect((await post("/v1/auth/unlock", { deviceSessionId, deviceSecret, pin: "0000" })).status).toBe(401);
    await t.db.execute(sql`update auth_failure set next_allowed_at = now() - interval '1 second'`);
    const ok = await post("/v1/auth/unlock", {
      deviceSessionId: deviceSessionId.toUpperCase(),
      deviceSecret,
      pin: "4821",
    });
    expect(ok.status).toBe(200);
    const keys = await rows(sql`select key from auth_failure where lower(key) = ${`dev:${deviceSessionId}`}`);
    expect(keys).toEqual([]);
  });

  it("40 wrong PINs at once over case variants of one id record one failure and refuse the rest", async () => {
    const release = stallPasswordWork();
    try {
      const { deviceSessionId, deviceSecret } = await enrol("r7.key.burst");
      const res = await Promise.all(
        Array.from({ length: 40 }, (_, i) =>
          post("/v1/auth/unlock", {
            deviceSessionId: variant(deviceSessionId, i + 1),
            deviceSecret,
            pin: "0000",
          }),
        ),
      );
      const tally: Record<number, number> = {};
      for (const r of res) tally[r.status] = (tally[r.status] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const keys = await rows(
        sql`select key, failures from auth_failure where lower(key) = ${`dev:${deviceSessionId}`}`,
      );
      expect(keys).toEqual([{ key: `dev:${deviceSessionId}`, failures: 1 }]);
    } finally {
      release();
    }
  });
});

type PasswordApi = {
  hash: (password: string) => Promise<string>;
  verify: (input: { hash: string; password: string }) => Promise<boolean>;
};

function watchPassword(api: PasswordApi) {
  const origHash = api.hash.bind(api);
  const origVerify = api.verify.bind(api);
  let ops = 0;
  api.hash = async (password: string) => {
    ops += 1;
    return origHash(password);
  };
  api.verify = async (input: { hash: string; password: string }) => {
    ops += 1;
    return origVerify(input);
  };
  return {
    ops: () => ops,
    reset: () => {
      ops = 0;
    },
    restore: () => {
      api.hash = origHash;
      api.verify = origVerify;
    },
  };
}

describe("empty forwarded password", () => {
  it("rejects an empty password with 400 before a charge or a hash", async () => {
    await createUser(t, { username: "r7.empty.none", password: "", roles: ["driver"] });
    await createUser(t, { username: "r7.empty.has", password: PASSWORD, roles: ["driver"] });
    await createUser(t, {
      username: "r7.empty.mailnone",
      email: "r7.empty.none@example.test",
      password: "",
      roles: ["driver"],
    });
    await createUser(t, {
      username: "r7.empty.mailhas",
      email: "r7.empty.has@example.test",
      password: PASSWORD,
      roles: ["driver"],
    });
    const ctx = await t.auth.$context;
    const watched = watchPassword(ctx.password as unknown as PasswordApi);
    const once = async (path: string, body: Record<string, unknown>) => {
      watched.reset();
      const res = await post(path, body);
      return { status: res.status, ops: watched.ops(), body: await res.json() };
    };
    try {
      const direct = await once("/v1/auth/sign-in", { username: "r7.empty.has", password: "" });
      const none = await once("/v1/auth/sign-in/username", { username: "r7.empty.none", password: "" });
      const unknown = await once("/v1/auth/sign-in/username", { username: "r7.empty.nobody", password: "" });
      const has = await once("/v1/auth/sign-in/username", { username: "r7.empty.has", password: "" });
      const mailNone = await once("/v1/auth/sign-in/email", {
        email: "r7.empty.none@example.test",
        password: "",
      });
      const mailUnknown = await once("/v1/auth/sign-in/email", {
        email: "r7.empty.nobody@example.test",
        password: "",
      });
      const mailHas = await once("/v1/auth/sign-in/email", {
        email: "r7.empty.has@example.test",
        password: "",
      });
      expect(direct.status).toBe(400);
      expect(direct.body).toMatchObject({
        type: "https://olliefms.org/problems/validation",
        status: 400,
        errors: [{ path: "password", message: "Too small: expected string to have >=1 characters" }],
      });
      expect(none).toEqual({ status: 400, ops: 0, body: direct.body });
      expect(unknown).toEqual(none);
      expect(has).toEqual(none);
      expect(mailNone).toEqual(none);
      expect(mailUnknown).toEqual(none);
      expect(mailHas).toEqual(none);
      const counted = await rows(
        sql`select key from auth_failure where key like 'name:r7.empty.%' or key like 'mail:r7.empty.%'`,
      );
      expect(counted).toEqual([]);
      const usernameOk = await post("/v1/auth/sign-in/username", {
        username: "r7.empty.has",
        password: PASSWORD,
      });
      const emailOk = await post("/v1/auth/sign-in/email", {
        email: "r7.empty.has@example.test",
        password: PASSWORD,
      });
      expect(usernameOk.status).not.toBe(429);
      expect(emailOk.status).not.toBe(429);
      expect(usernameOk.status).toBe(200);
      expect(emailOk.status).toBe(200);
    } finally {
      watched.restore();
    }
  });
});

describe("over-long email", () => {
  it("rejects an address over 254 characters with 400 before a verify and writes no row", async () => {
    const email = `${"a".repeat(250)}@example.test`;
    expect(email.length).toBeGreaterThan(254);
    await createUser(t, { username: "r7.long", email, password: PASSWORD, roles: ["owner"] });
    const ctx = await t.auth.$context;
    const watched = watchPassword(ctx.password as unknown as PasswordApi);
    const statuses: number[] = [];
    try {
      for (let i = 0; i < 15; i++) {
        watched.reset();
        const res = await post("/v1/auth/sign-in/email", { email, password: `wrong${i}` });
        statuses.push(res.status);
        expect(watched.ops()).toBe(0);
      }
      watched.reset();
      const ok = await post("/v1/auth/sign-in/email", { email, password: PASSWORD });
      expect(ok.status).toBe(400);
      expect(ok.headers.get("content-type")).toContain("application/problem+json");
      expect(await ok.json()).toMatchObject({
        type: "https://olliefms.org/problems/validation",
        status: 400,
        errors: [{ path: "email", message: "Too big: expected string to have <=254 characters" }],
      });
      expect(watched.ops()).toBe(0);
      watched.reset();
      const form = await t.app.request(
        "/v1/auth/sign-in/email",
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ email, password: "wrong-form" }).toString(),
        },
        from("203.0.113.77"),
      );
      expect(form.status).toBe(400);
      expect(watched.ops()).toBe(0);
    } finally {
      watched.restore();
    }
    expect(statuses).toEqual(Array(15).fill(400));
    const counted = await rows(sql`select count(*)::int as n from auth_failure where key like 'mail:aaaa%'`);
    expect(Number(counted[0]?.n)).toBe(0);
    expect((await post("/v1/auth/sign-in", { username: "r7.long", password: "x" })).status).toBe(401);
    expect((await post("/v1/auth/sign-in", { username: "r7.long", password: "y" })).status).toBe(429);
    expect((await post("/v1/auth/sign-in/username", { username: "r7.long", password: "z" })).status).toBe(
      429,
    );
  });
});

describe("unlock lock order", () => {
  it("does not deadlock when two unlocks would each lock the other's dev row", async () => {
    const a = await enrol("r7.lock.a");
    const b = await enrol("r7.lock.b");
    const keyA = `dev:${a.deviceSessionId}`;
    const keyB = `dev:${b.deviceSessionId}`;
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at) values
        (${keyA}, 4, now() - interval '3 days'),
        (${keyB}, 4, now() - interval '3 days')
    `);
    let turn = 0;
    let crossedLocks = 0;
    const held = arrivedGate(2);
    // Opposite order deadlocks only while both statements share the device
    // transaction. On the pool each statement commits, so the cross does not stick.
    setChargePrune(async (db) => {
      const mine = turn++;
      const first = mine % 2 === 0 ? keyA : keyB;
      const second = mine % 2 === 0 ? keyB : keyA;
      await db.execute(sql`select key from auth_failure where key = ${first} for update`);
      crossedLocks += 1;
      await held();
      await db.execute(sql`select key from auth_failure where key = ${second} for update`);
      crossedLocks += 1;
    });
    const res = await Promise.all([
      post("/v1/auth/unlock", {
        deviceSessionId: a.deviceSessionId,
        deviceSecret: a.deviceSecret,
        pin: "0000",
      }),
      post("/v1/auth/unlock", {
        deviceSessionId: b.deviceSessionId,
        deviceSecret: b.deviceSecret,
        pin: "0000",
      }),
    ]);
    expect(res.map((r) => r.status).sort((x, y) => x - y)).toEqual([401, 401]);
    expect(crossedLocks).toBe(4);
    const pins = await rows(sql`
      select id, pin_failures from device_sessions
      where id = ${a.deviceSessionId} or id = ${b.deviceSessionId}
    `);
    expect(pins.map((row) => Number(row.pin_failures)).sort()).toEqual([1, 1]);
  });
});

describe("malformed JSON", () => {
  it("returns a 400 problem on JSON routes and writes no limiter row", async () => {
    const user = await createUser(t, { username: "r7.json", password: PASSWORD, roles: ["owner"] });
    const { headers } = await signInAs(t, "r7.json", PASSWORD);
    const before = Number((await rows(sql`select count(*)::int as n from auth_failure`))[0]?.n);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = (path: string, extra: Record<string, string> = {}) =>
      t.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", ...extra },
        body: "{not json",
      });
    const problem = {
      type: "https://olliefms.org/problems/bad-request",
      title: "Bad Request",
      status: 400,
      detail: "Malformed JSON in request body",
    };
    try {
      const signIn = await send("/v1/auth/sign-in");
      const unlock = await send("/v1/auth/unlock");
      const apiKey = await send(`/v1/users/${user.id}/api-keys`, headers);
      for (const res of [signIn, unlock, apiKey]) {
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toEqual(problem);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    const after = Number((await rows(sql`select count(*)::int as n from auth_failure`))[0]?.n);
    expect(after).toBe(before);
  });

  it("returns the bad-request problem for an unparseable forwarded sign-in and writes no row", async () => {
    const before = Number((await rows(sql`select count(*)::int as n from auth_failure`))[0]?.n);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = (path: string) =>
      t.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      });
    const problem = {
      type: "https://olliefms.org/problems/bad-request",
      title: "Bad Request",
      status: 400,
      detail: "Malformed JSON in request body",
    };
    const disabled = {
      type: "https://olliefms.org/problems/local-sign-in-disabled",
      title: "Local Sign-In Disabled",
      status: 403,
      detail: "Password sign-in is disabled",
    };
    try {
      const username = await send("/v1/auth/sign-in/username");
      const email = await send("/v1/auth/sign-in/email");
      for (const res of [username, email]) {
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toEqual(problem);
      }
      expect(spy).not.toHaveBeenCalled();
      t.config.authLocalSignIn = false;
      const offUser = await send("/v1/auth/sign-in/username");
      const offMail = await send("/v1/auth/sign-in/email");
      for (const res of [offUser, offMail]) {
        expect(res.status).toBe(403);
        expect(res.headers.get("content-type")).toContain("application/problem+json");
        expect(await res.json()).toEqual(disabled);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      t.config.authLocalSignIn = true;
      spy.mockRestore();
    }
    const after = Number((await rows(sql`select count(*)::int as n from auth_failure`))[0]?.n);
    expect(after).toBe(before);
  });
});

describe("prune index", () => {
  it("uses the composite index and does not sort a tied timestamp", async () => {
    await t.db.execute(sql`
      insert into auth_failure (key, failures, next_allowed_at)
      select 'name:tie' || g, 1, timestamptz '2020-01-01+00'
      from generate_series(1, 4000) g
    `);
    try {
      await t.db.execute(sql`analyze auth_failure`);
      const plan = await rows(sql`
        explain (costs off)
        with doomed as (
          select key from auth_failure
          where next_allowed_at < now() - make_interval(secs => 86400)
          order by next_allowed_at, key
          limit 32
          for update skip locked
        )
        delete from auth_failure where key in (select key from doomed)
      `);
      const text = plan.map((row) => String(Object.values(row)[0])).join("\n");
      expect(text).toContain("auth_failure_next_allowed_at_key_idx");
      expect(text).not.toMatch(/\bSort\b/);
    } finally {
      await t.db.execute(sql`delete from auth_failure where key like 'name:tie%'`);
    }
  });
});
