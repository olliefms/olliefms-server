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
    const user = await createUser(t, { username: "m1.driver", password: PASSWORD, roles: ["driver"] });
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
    expect(await failureCount(`acct:${user.id}`)).toBe(1);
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
