import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../src/core/auth/directory.js";
import {
  passkey as passkeyTable,
  principal as principalTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, enrolRequest, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const HEARTBEAT_MS = 300;
const PROBLEM = "https://olliefms.org/problems/";

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
});
afterAll(async () => {
  await t.stop();
});

const get = (path: string, headers: Record<string, string> = {}) => t.app.request(path, { headers });

async function addPasskey(userId: string) {
  await t.db.insert(passkeyTable).values({
    userId,
    publicKey: "key",
    credentialID: `cred-${userId}`,
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
  });
}

// An owner with an access token, one a client narrowed, a passkey, and a truck
// device it enrolled, which is not its credential.
async function account(username: string) {
  const { id } = await createUser(t, { username, password: PASSWORD, roles: ["owner"] });
  const { headers } = await accessTokenFor(t, username);
  const narrowed = (await accessTokenFor(t, username, ["events:read"])).headers;
  await addPasskey(id);
  const enrolled = await enrol(t.app, headers);
  const deviceHeaders = (await unlock(t.app, enrolled.device.id, enrolled.secret)).headers;
  return { id, username, headers, narrowed, deviceHeaders };
}

// Reads a stream until it ends. False when it is still open after the budget.
async function endsWithin(res: Response, budgetMs: number): Promise<boolean> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const deadline = Date.now() + budgetMs;
  try {
    while (Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), deadline - Date.now());
        }),
      ]);
      clearTimeout(timer);
      if (chunk === "timeout") return false;
      if (chunk.done) return true;
    }
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type Disable = (userId: string, active: boolean) => Promise<unknown>;

const principalOnly: Disable = async (userId, active) => {
  const found = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, userId);
  await setStatus(t.db, found?.id ?? "", active ? "active" : "disabled");
};
const userOnly: Disable = (userId, active) =>
  t.db
    .update(userTable)
    .set({ status: active ? "active" : "disabled" })
    .where(eq(userTable.id, userId));

// The resource server judges an access token by its principal's status. Every
// way to disable an account (user disable, principal disable, the admin API)
// sets the principal's; the user's status alone is the authorization server's
// to judge: it stops new tokens and refreshes, and every write that
// administers accounts or creates something durable.
describe("disabling the principal", () => {
  it("cuts off every token, a narrowed one included, at once, and enabling gives them back", async () => {
    const a = await account("cut.principal");
    const credentials = [a.headers, a.narrowed];
    for (const headers of credentials) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
    await principalOnly(a.id, false);
    for (const headers of credentials) {
      for (const path of ["/v1/me", "/v1/events", "/v1/events/stream", `/v1/users/${a.id}/credentials`]) {
        const res = await get(path, headers);
        expect(res.status, path).toBe(403);
        expect(((await res.json()) as { type: string }).type).toBe(`${PROBLEM}principal_disabled`);
      }
    }
    expect((await enrolRequest(t.app, a.headers)).status).toBe(403);
    // A device belongs to its truck, not to whoever enrolled it.
    expect((await get("/v1/me", a.deviceHeaders)).status).toBe(200);

    await principalOnly(a.id, true);
    for (const headers of credentials) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
    expect((await enrolRequest(t.app, a.headers)).status).toBe(201);
  });

  it.each(["token", "narrowed token"] as const)(
    "ends an open %s stream within one heartbeat",
    async (credential) => {
      const a = await account(`sse.principal.${credential.replaceAll(" ", ".")}`);
      const headers = credential === "token" ? a.headers : a.narrowed;
      const res = await get("/v1/events/stream", headers);
      expect(res.status).toBe(200);
      const baseline = t.eventBus.subscriberCount();
      await new Promise((resolve) => setImmediate(resolve));
      await principalOnly(a.id, false);
      expect(await endsWithin(res, HEARTBEAT_MS + 100)).toBe(true);
      expect(t.eventBus.subscriberCount()).toBeLessThanOrEqual(baseline);
    },
  );

  it("leaves another user alone", async () => {
    const a = await account("other.principal.a");
    const b = await account("other.principal.b");
    await principalOnly(a.id, false);
    for (const headers of [b.headers, b.narrowed]) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
  });
});

describe("disabling the user alone", () => {
  it("stops new tokens and durable writes; a token already issued reads until it expires", async () => {
    const a = await account("cut.user");
    await userOnly(a.id, false);
    await expect(accessTokenFor(t, a.username)).rejects.toThrow(/denied/);
    expect((await enrolRequest(t.app, a.headers)).status).toBe(403);
    expect((await get("/v1/me", a.headers)).status).toBe(200);
    await userOnly(a.id, true);
    expect((await enrolRequest(t.app, a.headers)).status).toBe(201);
  });
});

describe("a principal whose id is not the user's", () => {
  // The user keeps a row under its own id, as the key requires, but under another
  // identity. The built-in identity (builtin, user id) is a second row.
  async function split(username: string) {
    const a = await account(username);
    await t.db
      .update(principalTable)
      .set({ issuer: "https://idp.example.test", subject: `moved-${a.id}` })
      .where(eq(principalTable.id, a.id));
    const [row] = await t.db
      .insert(principalTable)
      .values({ kind: "user", issuer: BUILTIN_ISSUER, subject: a.id, displayName: "Split Person" })
      .returning();
    if (!row) throw new Error("no principal");
    return { ...a, principalId: row.id };
  }

  it("is who every token resolves to", async () => {
    const a = await split("split.resolve");
    expect(a.principalId).not.toBe(a.id);
    const fresh = await accessTokenFor(t, a.username);
    for (const headers of [a.headers, a.narrowed, fresh.headers]) {
      const res = await get("/v1/me", headers);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ id: a.principalId, displayName: "Split Person" });
    }
  });

  it("still owns its account's credentials by user id", async () => {
    const a = await split("split.own");
    expect((await get(`/v1/users/${a.id}/credentials`, a.headers)).status).toBe(200);
    const [key] = await t.db
      .select({ id: passkeyTable.id })
      .from(passkeyTable)
      .where(eq(passkeyTable.userId, a.id));
    const dropped = await t.app.request(`/v1/users/${a.id}/credentials/${key?.id}`, {
      method: "DELETE",
      headers: a.headers,
    });
    expect(dropped.status).toBe(204);
  });

  it("is cut off by its own status, not by the row that shares the user's id", async () => {
    const a = await split("split.status");
    await setStatus(t.db, a.id, "disabled");
    expect((await get("/v1/me", a.headers)).status).toBe(200);
    expect((await get("/v1/me", a.narrowed)).status).toBe(200);
    const stream = await get("/v1/events/stream", a.headers);
    expect(await endsWithin(stream, HEARTBEAT_MS * 2)).toBe(false);
    await setStatus(t.db, a.principalId, "disabled");
    expect((await get("/v1/me", a.headers)).status).toBe(403);
    expect((await get("/v1/me", a.narrowed)).status).toBe(403);
    await expect(accessTokenFor(t, a.username)).rejects.toThrow(/denied/);
  });

  it("resolves nobody when the builtin identity is gone", async () => {
    const a = await split("split.gone");
    await t.db
      .delete(principalTable)
      .where(and(eq(principalTable.issuer, BUILTIN_ISSUER), eq(principalTable.subject, a.id)));
    for (const headers of [a.headers, a.narrowed]) {
      const res = await get("/v1/me", headers);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { type: string }).type).toBe(`${PROBLEM}principal_not_provisioned`);
    }
    await expect(accessTokenFor(t, a.username)).rejects.toThrow(/denied/);
  });
});
