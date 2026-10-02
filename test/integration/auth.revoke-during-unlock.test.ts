import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { createSessionIssuer } from "../../src/auth/betterAuth.js";
import type { Role } from "../../src/auth/roles.js";
import * as schema from "../../src/db/schema/index.js";
import { deviceSessions, session as sessionTable } from "../../src/db/schema/index.js";
import { createEventBus } from "../../src/events/bus.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

const PASSWORD = "correct horse battery";

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// The old tree still requires a hot state. The new tree deleted that module.
async function hotStateDep(): Promise<Record<string, unknown>> {
  try {
    const name = "../../src/hotstate/memory.js";
    const mod = (await import(name)) as { MemoryHotState?: new () => unknown };
    if (!mod.MemoryHotState) return {};
    return { hotState: new mod.MemoryHotState() };
  } catch {
    return {};
  }
}

function gateRevokeCommit(pool: pg.Pool, atCommit: { resolve: () => void }, held: Promise<void>) {
  const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  const gated = new WeakSet<object>();
  const wrap = (client: pg.PoolClient) => {
    if (gated.has(client)) return client;
    gated.add(client);
    let revokeStarted = false;
    const query = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const cfg = args[0] as string | { text?: string } | undefined;
      const text = typeof cfg === "string" ? cfg : (cfg?.text ?? "");
      if (/^\s*update\b/i.test(text) && /device_sessions/i.test(text)) revokeStarted = true;
      if (revokeStarted && /^\s*commit\b/i.test(text)) {
        atCommit.resolve();
        return held.then(() => query(...args));
      }
      return query(...args);
    };
    return client;
  };
  (pool as unknown as { connect: (cb?: unknown) => unknown }).connect = (cb?: unknown) => {
    if (typeof cb === "function") {
      connect().then(
        (client) =>
          (cb as (err: unknown, client: unknown, done: unknown) => void)(
            undefined,
            wrap(client),
            client.release.bind(client),
          ),
        (err) => (cb as (err: unknown) => void)(err),
      );
      return undefined;
    }
    return connect().then(wrap);
  };
}

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

describe("revoked device sessions", () => {
  it("refuses a session while the revoked device's session row still exists", async () => {
    await createUser(t, { username: "revoked.row", password: PASSWORD, roles: ["owner"] });
    const s = await signInAs(t, "revoked.row", PASSWORD);
    const enrol = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "phone", platform: "android", pin: "4821" }, s.headers),
    );
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };
    const unlock = await t.app.request(
      "/v1/auth/unlock",
      json({ deviceSessionId, deviceSecret, pin: "4821" }),
      from("198.51.100.40"),
    );
    expect(unlock.status).toBe(200);
    const { token } = (await unlock.json()) as { token: string };
    await t.db
      .update(deviceSessions)
      .set({ revokedAt: new Date() })
      .where(eq(deviceSessions.id, deviceSessionId));
    const still = await t.db.select().from(sessionTable).where(eq(sessionTable.token, token));
    expect(still).toHaveLength(1);
    const me = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });
    expect(me.status).toBe(401);
    const session = await t.app.request("/v1/auth/get-session", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await session.json()).toBeNull();
  });

  it("a session minted while revoke is in flight does not survive the revoke", async () => {
    const owner = await createUser(t, { username: "race.owner", password: PASSWORD, roles: ["owner"] });
    const s = await signInAs(t, "race.owner", PASSWORD);
    const enrol = await t.app.request(
      "/v1/auth/device-sessions",
      json({ deviceName: "phone", platform: "android", pin: "4821" }, s.headers),
    );
    expect(enrol.status).toBe(201);
    const { deviceSessionId, deviceSecret } = (await enrol.json()) as {
      deviceSessionId: string;
      deviceSecret: string;
    };

    const issueGate = deferred();
    const atIssue = deferred();
    const realIssue = createSessionIssuer(t.auth, t.db);
    // Old unlock calls issueSession after it releases the device row. New unlock
    // calls it inside that lock and passes the transaction. Forward every
    // argument so the new insert stays on the locked transaction. Hold the
    // revoke COMMIT only after its device update, and open that gate after the
    // unlock has finished its re-read. Opening it earlier hides the old race.
    // Waiting for the COMMIT before opening the issue gate deadlocks the new
    // code, because revoke cannot take the row until the unlock commits.
    const issueSession = async (userId: string, roles: Role[] | null, ...rest: unknown[]) => {
      atIssue.resolve();
      await issueGate.promise;
      return (realIssue as unknown as (...args: unknown[]) => Promise<string>)(userId, roles, ...rest);
    };

    const gatedPool = new pg.Pool({ connectionString: t.url, max: 4 });
    const commitGate = deferred();
    const atCommit = deferred();
    gateRevokeCommit(gatedPool, atCommit, commitGate.promise);
    let bus: Awaited<ReturnType<typeof createEventBus>> | undefined;
    try {
      bus = await createEventBus(t.db, t.pool);
      const hot = await hotStateDep();
      const appA = buildApp({
        db: t.db,
        auth: t.auth,
        config: t.config,
        version: "test",
        driverProfileIdFor: async () => null,
        issueSession,
        eventBus: bus,
        ...hot,
      } as Parameters<typeof buildApp>[0]);
      const appB = buildApp({
        db: drizzle(gatedPool, { schema }),
        auth: t.auth,
        config: t.config,
        version: "test",
        driverProfileIdFor: async () => null,
        issueSession: realIssue,
        eventBus: bus,
        ...hot,
      } as Parameters<typeof buildApp>[0]);

      const unlockP = appA.request(
        "/v1/auth/unlock",
        json({ deviceSessionId, deviceSecret, pin: "4821" }),
        from("198.51.100.41"),
      );
      await Promise.race([
        atIssue.promise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("unlock did not reach issueSession")), 20_000),
        ),
      ]);
      const revokeP = appB.request(`/v1/users/${owner.id}/credentials/${deviceSessionId}`, {
        method: "DELETE",
        headers: s.headers,
      });
      const commitFirst = await Promise.race([
        atCommit.promise.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 3_000)),
      ]);
      issueGate.resolve();
      const unlock = await unlockP;
      if (!commitFirst) await atCommit.promise;
      commitGate.resolve();
      expect((await revokeP).status).toBe(204);

      const [ds] = await t.db.select().from(deviceSessions).where(eq(deviceSessions.id, deviceSessionId));
      expect(ds?.revokedAt).not.toBeNull();
      expect([200, 401]).toContain(unlock.status);
      if (unlock.status === 200) {
        const { token } = (await unlock.json()) as { token: string };
        const me = await t.app.request("/v1/me", { headers: { authorization: `Bearer ${token}` } });
        expect(me.status).toBe(401);
      }
    } finally {
      issueGate.resolve();
      commitGate.resolve();
      await bus?.stop();
      await gatedPool.end();
    }
  });
});
