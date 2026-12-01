import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setLimiterClock } from "../../src/auth/accountLimit.js";
import { setPasswordWorkDelay } from "../../src/auth/passwordWork.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { stallPasswordWork } from "../helpers/stallPasswordWork.js";

const PASSWORD = "correct horse battery";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const post = (path: string, body: unknown, ip: string, type = "application/json") =>
  t.app.request(
    path,
    {
      method: "POST",
      headers: { "content-type": type },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    from(ip),
  );

const direct = (username: string, password: string, ip: string, scopes?: string[]) =>
  post("/v1/auth/sign-in", { username, password, ...(scopes ? { scopes } : {}) }, ip);

async function waitSeconds(key: string): Promise<number> {
  try {
    const result = await t.db.execute(
      sql`select extract(epoch from (next_allowed_at - now())) as delay from auth_failure where key = ${key}`,
    );
    const rows = (result as { rows?: Array<{ delay?: unknown }> }).rows;
    const raw = rows?.[0]?.delay;
    if (raw === undefined || raw === null) return 0;
    const delay = typeof raw === "number" ? raw : Number(raw);
    return Number.isFinite(delay) ? delay : -1;
  } catch {
    return -1;
  }
}

describe("per-account sign-in limit", () => {
  it("refuses the next attempt after one wrong password", async () => {
    await createUser(t, { username: "backoff.user", password: PASSWORD, roles: ["owner"] });
    expect((await direct("backoff.user", "nope", "198.51.100.1")).status).toBe(401);
    expect((await direct("backoff.user", PASSWORD, "198.51.100.1")).status).toBe(429);
  });

  it("keeps that wait when the refused attempt arrives immediately", async () => {
    await createUser(t, { username: "hold.user", password: PASSWORD, roles: ["owner"] });
    expect((await direct("hold.user", "nope", "198.51.100.2")).status).toBe(401);
    expect((await direct("hold.user", PASSWORD, "198.51.100.2")).status).toBe(429);
    const delay = await waitSeconds("name:hold.user");
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(1.5);
  });

  it("doubles the wait for the next admitted failure", async () => {
    await createUser(t, { username: "double.user", password: PASSWORD, roles: ["owner"] });
    const key = "name:double.user";
    expect((await direct("double.user", "nope", "198.51.100.3")).status).toBe(401);
    const first = await waitSeconds(key);
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThanOrEqual(1.5);
    try {
      await t.db.execute(
        sql`update auth_failure set next_allowed_at = now() - interval '1 second' where key = ${key}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/auth_failure/.test(message)) throw err;
    }
    expect((await direct("double.user", "nope", "198.51.100.3")).status).toBe(401);
    const second = await waitSeconds(key);
    expect(second).toBeGreaterThan(1.5);
    expect(second).toBeLessThanOrEqual(3);
  });

  it("refuses for the capped wait and allows a sign-in once that wait has passed", async () => {
    await createUser(t, { username: "cap.user", password: PASSWORD, roles: ["owner"] });
    const key = "name:cap.user";
    try {
      await t.db.execute(sql`
        insert into auth_failure (key, failures, next_allowed_at)
        values (${key}, 40, now() + make_interval(secs => 900))
      `);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/auth_failure/.test(message)) throw err;
    }
    expect((await direct("cap.user", PASSWORD, "198.51.100.4")).status).toBe(429);
    await t.db.execute(
      sql`update auth_failure set next_allowed_at = now() - interval '1 second' where key = ${key}`,
    );
    expect((await direct("cap.user", PASSWORD, "198.51.100.4")).status).toBe(200);
    expect((await direct("cap.user", "nope", "198.51.100.4")).status).toBe(401);
    const delay = await waitSeconds(key);
    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(1.5);
  });

  it("keeps email and username on separate rows and still signs in one account", async () => {
    const user = await createUser(t, {
      username: "shared.user",
      email: "shared.user@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    const email = await post(
      "/v1/auth/sign-in/email",
      { email: "Shared.User@Example.Test", password: "nope" },
      "198.51.100.5",
    );
    expect(email.status).toBe(401);
    const byName = await direct("shared.user", PASSWORD, "198.51.100.6");
    expect(byName.status).toBe(200);
    expect(((await byName.json()) as { user: { id: string } }).user.id).toBe(user.id);
    expect(
      (
        await post(
          "/v1/auth/sign-in/email",
          { email: "shared.user@example.test", password: "nope" },
          "198.51.100.5",
        )
      ).status,
    ).toBe(429);

    await createUser(t, {
      username: "shared.form",
      email: "shared.form@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    const form = await post(
      "/v1/auth/sign-in/email",
      new URLSearchParams({ email: "shared.form@example.test", password: "nope" }).toString(),
      "198.51.100.7",
      "application/x-www-form-urlencoded",
    );
    expect(form.status).toBe(401);
    expect(
      (
        await post(
          "/v1/auth/sign-in/email",
          { email: "shared.form@example.test", password: PASSWORD },
          "198.51.100.8",
        )
      ).status,
    ).toBe(429);

    const named = await createUser(t, {
      username: "shared.name",
      email: "shared.name@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    const username = await post(
      "/v1/auth/sign-in/username",
      { username: "shared.name", password: "nope" },
      "198.51.100.9",
    );
    expect(username.status).toBe(401);
    expect((await direct("shared.name", PASSWORD, "198.51.100.10")).status).toBe(429);
    const byEmail = await post(
      "/v1/auth/sign-in/email",
      { email: "shared.name@example.test", password: PASSWORD },
      "198.51.100.10",
    );
    expect(byEmail.status).toBe(200);
    expect(((await byEmail.json()) as { user: { id: string } }).user.id).toBe(named.id);
  });

  it("does not count an email better-auth rejects with 400", async () => {
    await createUser(t, {
      username: "space.mail",
      email: "space.mail@example.test",
      password: PASSWORD,
      roles: ["owner"],
    });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await post(
        "/v1/auth/sign-in/email",
        { email: " space.mail@example.test", password: "x" },
        "198.51.100.11",
      );
      statuses.push(res.status);
    }
    expect(statuses).toEqual(Array(11).fill(400));
    expect((await direct("space.mail", PASSWORD, "198.51.100.12")).status).toBe(200);
  });

  it("does not count a username body better-auth rejects with 400", async () => {
    await createUser(t, { username: "only.user", password: PASSWORD, roles: ["owner"] });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const res = await post("/v1/auth/sign-in/username", { username: "only.user" }, "198.51.100.13");
      statuses.push(res.status);
    }
    expect(statuses).toEqual(Array(11).fill(400));
    expect((await direct("only.user", PASSWORD, "198.51.100.14")).status).toBe(200);
  });

  it("gives an unknown username the same responses as a real one", async () => {
    await createUser(t, { username: "real.user", password: PASSWORD, roles: ["owner"] });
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
    try {
      hashes = 0;
      verifies = 0;
      const real = await direct("real.user", "nope", "198.51.100.15");
      expect(real.status).toBe(401);
      expect(verifies).toBe(1);
      expect(hashes).toBe(0);
      hashes = 0;
      verifies = 0;
      const missing = await direct("missing.user", "nope", "198.51.100.16");
      expect(missing.status).toBe(401);
      expect(hashes).toBe(1);
      expect(verifies).toBe(0);
      expect(await missing.json()).toEqual(await real.json());

      hashes = 0;
      verifies = 0;
      const realAgain = await direct("real.user", PASSWORD, "198.51.100.17");
      const missingAgain = await direct("missing.user", "nope", "198.51.100.18");
      expect(realAgain.status).toBe(429);
      expect(missingAgain.status).toBe(429);
      expect(hashes).toBe(0);
      expect(verifies).toBe(0);
      expect(await missingAgain.json()).toEqual(await realAgain.json());

      const other = await direct("missing.other", "nope", "198.51.100.19");
      expect(other.status).toBe(401);
    } finally {
      passwordApi.hash = origHash;
      passwordApi.verify = origVerify;
    }
  });

  it("still limits an email of 254 characters and does not key a longer one", async () => {
    const local = "a".repeat(64);
    const domain = `${"b".repeat(185)}.com`;
    const capped = `${local}@${domain}`;
    expect(capped.length).toBe(254);
    expect(
      (await post("/v1/auth/sign-in/email", { email: capped, password: "guess" }, "198.51.100.20")).status,
    ).toBe(401);
    expect(
      (await post("/v1/auth/sign-in/email", { email: capped, password: "guess" }, "198.51.100.21")).status,
    ).toBe(429);
    const email = `${"a".repeat(300)}@example.com`;
    const first = await post("/v1/auth/sign-in/email", { email, password: "guess" }, "198.51.100.22");
    const second = await post("/v1/auth/sign-in/email", { email, password: "guess" }, "198.51.100.23");
    expect(first.status).toBe(400);
    expect(second.status).toBe(first.status);
    expect(await waitSeconds(`mail:${email}`)).toBe(0);
  });

  it("does not let unreadable forwarded bodies refuse a later sign-in", async () => {
    await createUser(t, { username: "junk.body", password: PASSWORD, roles: ["owner"] });
    for (let i = 0; i < 30; i++) {
      await post("/v1/auth/sign-in/username", "{not json", "198.51.100.22");
    }
    expect((await direct("junk.body", PASSWORD, "198.51.100.22")).status).toBe(200);
  });

  it("does not let malformed usernames refuse the real account", async () => {
    await createUser(t, { username: "plain.user", password: PASSWORD, roles: ["owner"] });
    for (let i = 0; i < 30; i++) {
      expect((await direct(`Bad.User.${i}`, "x", "198.51.100.23")).status).toBe(401);
    }
    expect((await direct("plain.user", PASSWORD, "198.51.100.23")).status).toBe(200);
    for (let i = 0; i < 11; i++) {
      expect(
        (
          await post(
            "/v1/auth/sign-in/username",
            { username: "Jim.Phillips", password: "x" },
            "198.51.100.24",
          )
        ).status,
      ).toBe(422);
    }
    expect((await direct("plain.user", PASSWORD, "198.51.100.25")).status).toBe(200);
  });

  it("does not start a backoff when the scope set is refused", async () => {
    await createUser(t, { username: "role.user", password: PASSWORD, roles: ["driver"] });
    expect((await direct("role.user", PASSWORD, "198.51.100.26", ["users:write"])).status).toBe(403);
    expect(await waitSeconds("name:role.user")).toBe(0);
    expect((await direct("role.user", PASSWORD, "198.51.100.26", [])).status).toBe(403);
    expect(await waitSeconds("name:role.user")).toBe(0);
  });

  it("40 wrong passwords at once record one failure and refuse the rest", async () => {
    await createUser(t, { username: "burst.user", password: PASSWORD, roles: ["owner"] });
    const release = stallPasswordWork();
    try {
      const statuses = await Promise.all(
        Array.from(
          { length: 40 },
          async (_, i) => (await direct("burst.user", "nope", `198.18.1.${i}`)).status,
        ),
      );
      const tally: Record<number, number> = {};
      for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const result = await t.db.execute(
        sql`select failures from auth_failure where key = ${"name:burst.user"}`,
      );
      const rows = (result as { rows?: Array<{ failures?: unknown }> }).rows;
      expect(Number(rows?.[0]?.failures)).toBe(1);
    } finally {
      release();
    }
  });

  it("40 wrong passwords at once record one failure when the burst outlasts the first wait", async () => {
    await createUser(t, { username: "burst.slow", password: PASSWORD, roles: ["owner"] });
    const frozen = new Date();
    setLimiterClock(() => frozen);
    setPasswordWorkDelay(() => new Promise((resolve) => setTimeout(resolve, 1500)));
    try {
      const statuses = await Promise.all(
        Array.from(
          { length: 40 },
          async (_, i) => (await direct("burst.slow", "nope", `198.18.2.${i}`)).status,
        ),
      );
      const tally: Record<number, number> = {};
      for (const s of statuses) tally[s] = (tally[s] ?? 0) + 1;
      expect(tally).toEqual({ 401: 1, 429: 39 });
      const result = await t.db.execute(
        sql`select failures from auth_failure where key = ${"name:burst.slow"}`,
      );
      const rows = (result as { rows?: Array<{ failures?: unknown }> }).rows;
      expect(Number(rows?.[0]?.failures)).toBe(1);
    } finally {
      setPasswordWorkDelay(undefined);
      setLimiterClock(undefined);
    }
  });

  it("does not let a password failure block unlock", async () => {
    await createUser(t, { username: "unlock.user", password: PASSWORD, roles: ["driver"] });
    const signedIn = await direct("unlock.user", PASSWORD, "198.51.100.27");
    expect(signedIn.status).toBe(200);
    const { token } = (await signedIn.json()) as { token: string };
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: "phone", platform: "android", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };
    expect((await direct("unlock.user", "nope", "198.51.100.28")).status).toBe(401);
    const unlock = await post(
      "/v1/auth/unlock",
      { deviceSessionId, deviceSecret, pin: "4821" },
      "198.51.100.29",
    );
    expect(unlock.status).toBe(200);
  });

  it("does not let a PIN failure block sign-in", async () => {
    await createUser(t, { username: "pin.user", password: PASSWORD, roles: ["driver"] });
    const signedIn = await direct("pin.user", PASSWORD, "198.51.100.30");
    expect(signedIn.status).toBe(200);
    const { token } = (await signedIn.json()) as { token: string };
    const enrol = await t.app.request("/v1/auth/device-sessions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ deviceName: "phone", platform: "android", pin: "4821" }),
    });
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };
    expect(
      (await post("/v1/auth/unlock", { deviceSessionId, deviceSecret, pin: "0000" }, "198.51.100.31")).status,
    ).toBe(401);
    expect((await direct("pin.user", PASSWORD, "198.51.100.32")).status).toBe(200);
  });
});
