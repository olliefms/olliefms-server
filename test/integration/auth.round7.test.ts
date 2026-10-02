import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    const keys = await rows(
      sql`select key from auth_failure where lower(key) = ${`dev:${deviceSessionId}`}`,
    );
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
