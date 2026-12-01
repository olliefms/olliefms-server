import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setPasswordWorkDelay } from "../../src/auth/passwordWork.js";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../src/core/auth/directory.js";
import {
  authFailure,
  deviceSessions,
  principal as principalTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { json } from "../helpers/cli.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import {
  authenticationResponse,
  createSoftwarePasskey,
  passkeyChallengeCookie,
  registrationResponse,
} from "../helpers/webauthn.js";

const PASSWORD = "correct horse battery";
const PIN = "4821";
const HEARTBEAT_MS = 300;

let t: TestApp;
beforeAll(async () => {
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
});
afterAll(async () => {
  await t.stop();
});

let address = 0;
const ip = () => from(`198.51.100.${(address++ % 250) + 1}`);
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  t.app.request(path, json(body, headers), ip());
const get = (path: string, headers: Record<string, string> = {}) => t.app.request(path, { headers });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

const sessionTokens = async (userId: string) =>
  (await t.db.select({ token: sessionTable.token }).from(sessionTable).where(eq(sessionTable.userId, userId)))
    .map((row) => row.token)
    .sort();

const failures = async (key: string) =>
  (await t.db.select().from(authFailure).where(eq(authFailure.key, key)))[0]?.failures ?? 0;

async function registerPasskey(headers: Record<string, string>) {
  const options = await get("/v1/auth/passkey/generate-register-options", headers);
  expect(options.status).toBe(200);
  const challenge = ((await options.json()) as { challenge: string }).challenge;
  const passkey = createSoftwarePasskey();
  const res = await t.app.request("/v1/auth/passkey/verify-registration", {
    method: "POST",
    headers: {
      ...headers,
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: passkeyChallengeCookie(options),
    },
    body: JSON.stringify({ name: "laptop", response: registrationResponse(passkey, challenge) }),
  });
  expect(res.status).toBe(200);
  return passkey;
}

async function passkeySignIn(passkey: ReturnType<typeof createSoftwarePasskey>) {
  const options = await get("/v1/auth/passkey/generate-authenticate-options");
  const challenge = ((await options.json()) as { challenge: string }).challenge;
  return t.app.request("/v1/auth/passkey/verify-authentication", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      cookie: passkeyChallengeCookie(options),
    },
    body: JSON.stringify({ response: authenticationResponse(passkey, challenge) }),
  });
}

// An owner with every kind of credential: a session, an unlocked device, an API
// key and a passkey.
async function account(username: string) {
  const email = `${username}@example.com`;
  const { id } = await createUser(t, { username, email, password: PASSWORD, roles: ["owner"] });
  const { headers } = await signInAs(t, username, PASSWORD);
  const enrolled = await post(
    "/v1/auth/device-sessions",
    { deviceName: "phone", platform: "ios", pin: PIN },
    headers,
  );
  expect(enrolled.status).toBe(201);
  const device = (await enrolled.json()) as { deviceSessionId: string; deviceSecret: string };
  const unlocked = await post("/v1/auth/unlock", { ...device, pin: PIN });
  expect(unlocked.status).toBe(200);
  const deviceHeaders = bearer(((await unlocked.json()) as { token: string }).token);
  const created = await post(`/v1/users/${id}/api-keys`, { name: "k" }, headers);
  expect(created.status).toBe(201);
  const key = bearer(((await created.json()) as { key: string }).key);
  const passkey = await registerPasskey(headers);
  return { id, username, email, headers, deviceHeaders, device, key, passkey };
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

// Every credential needs both statuses, so each one alone must cut it off.
describe.each([
  ["the principal alone", principalOnly, "principal"],
  ["the user alone", userOnly, "user"],
])("disabling %s", (_name, disable, tag) => {
  it("cuts off every session and API key at once, and enabling gives them back", async () => {
    const a = await account(`cut.${tag}`);
    const manager = await account(`cut.${tag}.manager`);
    for (const headers of [a.headers, a.deviceHeaders, a.key]) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
    await disable(a.id, false);
    for (const headers of [a.headers, a.deviceHeaders, a.key]) {
      expect((await get("/v1/me", headers)).status).toBe(401);
      expect((await get("/v1/events", headers)).status).toBe(401);
      expect((await get("/v1/events/stream", headers)).status).toBe(401);
      expect((await get(`/v1/users/${a.id}/api-keys`, headers)).status).toBe(401);
    }
    const signedOut = await get("/v1/auth/get-session", a.headers);
    expect(await signedOut.json()).toBeNull();
    const credential = await get("/v1/auth/passkey/list-user-passkeys", a.headers);
    expect(credential.status).toBe(403);
    expect(await credential.json()).toMatchObject({
      detail: "Credential management requires an active user",
    });
    expect((await post(`/v1/users/${a.id}/api-keys`, { name: "k2" }, a.headers)).status).toBe(403);
    // Nobody can mint a key for them either.
    const forThem = await post(`/v1/users/${a.id}/api-keys`, { name: "k3" }, manager.headers);
    expect(forThem.status).toBe(404);
    expect(await forThem.json()).toMatchObject({ detail: "User not found" });

    await disable(a.id, true);
    for (const headers of [a.headers, a.deviceHeaders, a.key]) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
    expect((await post(`/v1/users/${a.id}/api-keys`, { name: "k4" }, manager.headers)).status).toBe(201);
  });

  it("refuses a device unlock without charging it", async () => {
    const a = await account(`unlock.${tag}`);
    await disable(a.id, false);
    const before = await sessionTokens(a.id);
    for (const pin of [PIN, "0000"]) {
      const res = await post("/v1/auth/unlock", { ...a.device, pin });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ detail: "Unknown device session" });
    }
    expect(await sessionTokens(a.id)).toEqual(before);
    expect(await failures(`dev:${a.device.deviceSessionId}`)).toBe(0);
    const [row] = await t.db
      .select()
      .from(deviceSessions)
      .where(eq(deviceSessions.id, a.device.deviceSessionId));
    expect(row).toMatchObject({ pinFailures: 0, revokedAt: null });
  });

  // The pre-check passes, and the disable commits before the charge.
  it("refuses an unlock disabled before its charge", async () => {
    const a = await account(`unlock.charge.${tag}`);
    const before = await sessionTokens(a.id);
    const client = await t.pool.connect();
    try {
      // The prune between the pre-check and the charge waits on this.
      await client.query("begin");
      await client.query("lock table auth_failure in exclusive mode");
      const pending = post("/v1/auth/unlock", { ...a.device, pin: PIN });
      const started = Date.now();
      for (;;) {
        const { rows } = await client.query(
          `select count(*)::int as n from pg_locks
           where relation = 'auth_failure'::regclass and not granted`,
        );
        if (rows[0].n > 0) break;
        if (Date.now() - started > 5_000) throw new Error("the unlock never reached the prune");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await disable(a.id, false);
      await client.query("commit");
      expect((await pending).status).toBe(401);
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(await sessionTokens(a.id)).toEqual(before);
    const [row] = await t.db
      .select()
      .from(deviceSessions)
      .where(eq(deviceSessions.id, a.device.deviceSessionId));
    expect(row?.pinFailures).toBe(0);
  });

  // The charge passes, and the disable commits while the PIN is compared.
  it("mints no session for an unlock disabled during the PIN compare", async () => {
    const a = await account(`unlock.compare.${tag}`);
    const before = await sessionTokens(a.id);
    setPasswordWorkDelay(async () => {
      await disable(a.id, false);
    });
    try {
      const res = await post("/v1/auth/unlock", { ...a.device, pin: PIN });
      expect(res.status).toBe(401);
    } finally {
      setPasswordWorkDelay(undefined);
    }
    expect(await sessionTokens(a.id)).toEqual(before);
  });

  it.each([
    ["/v1/auth/sign-in", "username", "name"],
    ["/v1/auth/sign-in/username", "username", "name"],
    ["/v1/auth/sign-in/email", "email", "mail"],
  ] as const)("refuses %s as a wrong password, with no session", async (path, field, key) => {
    const username = `in.${tag}.${path.split("/").length}.${field}`;
    const email = `${username}@example.com`;
    const { id } = await createUser(t, { username, email, password: PASSWORD, roles: ["driver"] });
    const identifier = field === "username" ? username : email;
    const wrong = await post(path, { [field]: identifier, password: "not the password" });
    expect(wrong.status).toBe(401);
    // Past the backoff the wrong password earned.
    await t.db.delete(authFailure);
    await disable(id, false);
    const res = await post(path, { [field]: identifier, password: PASSWORD });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(await wrong.json());
    expect(res.headers.get("set-auth-token")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionTokens(id)).toEqual([]);
    expect(await failures(`${key}:${identifier}`)).toBe(1);
  });

  it("refuses a passkey sign-in, with no session", async () => {
    const a = await account(`passkey.${tag}`);
    await disable(a.id, false);
    const before = await sessionTokens(a.id);
    const res = await passkeySignIn(a.passkey);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ message: "Authentication failed", code: "AUTHENTICATION_FAILED" });
    expect(res.headers.get("set-auth-token")).toBeNull();
    expect(res.headers.getSetCookie()).toEqual([]);
    expect(await sessionTokens(a.id)).toEqual(before);
    await disable(a.id, true);
    expect((await passkeySignIn(a.passkey)).status).toBe(200);
  });

  it.each(["session", "device session", "API key"] as const)(
    "ends an open %s stream within one heartbeat",
    async (credential) => {
      const a = await account(`sse.${tag}.${credential.replaceAll(" ", ".").toLowerCase()}`);
      const headers = { session: a.headers, "device session": a.deviceHeaders, "API key": a.key }[credential];
      const res = await get("/v1/events/stream", headers);
      expect(res.status).toBe(200);
      const baseline = t.eventBus.subscriberCount();
      await new Promise((resolve) => setImmediate(resolve));
      await disable(a.id, false);
      expect(await endsWithin(res, HEARTBEAT_MS + 100)).toBe(true);
      expect(t.eventBus.subscriberCount()).toBeLessThanOrEqual(baseline);
    },
  );

  it("leaves another user alone", async () => {
    const a = await account(`other.${tag}.a`);
    const b = await account(`other.${tag}.b`);
    await disable(a.id, false);
    for (const headers of [b.headers, b.deviceHeaders, b.key]) {
      expect((await get("/v1/me", headers)).status).toBe(200);
    }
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

  it("is who every credential resolves to", async () => {
    const a = await split("split.resolve");
    expect(a.principalId).not.toBe(a.id);
    const signedIn = await signInAs(t, a.username, PASSWORD);
    const unlocked = await post("/v1/auth/unlock", { ...a.device, pin: PIN });
    expect(unlocked.status).toBe(200);
    const device = bearer(((await unlocked.json()) as { token: string }).token);
    for (const headers of [a.headers, a.deviceHeaders, a.key, signedIn.headers, device]) {
      const res = await get("/v1/me", headers);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        id: a.principalId,
        displayName: "Split Person",
        username: a.username,
        issuer: null,
      });
    }
    expect((await passkeySignIn(a.passkey)).status).toBe(200);
  });

  it("still owns its account's credentials by user id", async () => {
    const a = await split("split.own");
    expect((await get(`/v1/users/${a.id}/credentials`, a.headers)).status).toBe(200);
    expect((await post(`/v1/users/${a.id}/api-keys`, { name: "more" }, a.headers)).status).toBe(201);
  });

  it("is cut off by its own status, not by the row that shares the user's id", async () => {
    const a = await split("split.status");
    await setStatus(t.db, a.id, "disabled");
    expect((await get("/v1/me", a.headers)).status).toBe(200);
    expect((await get("/v1/me", a.key)).status).toBe(200);
    const stream = await get("/v1/events/stream", a.headers);
    expect(await endsWithin(stream, HEARTBEAT_MS * 2)).toBe(false);
    await setStatus(t.db, a.principalId, "disabled");
    expect((await get("/v1/me", a.headers)).status).toBe(401);
    expect((await get("/v1/me", a.key)).status).toBe(401);
    expect((await post("/v1/auth/unlock", { ...a.device, pin: PIN })).status).toBe(401);
    expect((await post("/v1/auth/sign-in", { username: a.username, password: PASSWORD })).status).toBe(401);
  });

  it("resolves nobody when the builtin identity is gone", async () => {
    const a = await split("split.gone");
    await t.db
      .delete(principalTable)
      .where(and(eq(principalTable.issuer, BUILTIN_ISSUER), eq(principalTable.subject, a.id)));
    expect((await get("/v1/me", a.headers)).status).toBe(401);
    expect((await get("/v1/me", a.key)).status).toBe(401);
    expect((await post("/v1/auth/unlock", { ...a.device, pin: PIN })).status).toBe(401);
    expect((await post("/v1/auth/sign-in", { username: a.username, password: PASSWORD })).status).toBe(401);
  });
});
