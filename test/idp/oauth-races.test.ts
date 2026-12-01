import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revokeUserCredentials } from "../../src/core/auth/builtinAccount.js";
import { session as sessionTable } from "../../src/db/schema/auth.js";
import { oauthConsent, oauthRefreshToken } from "../../src/db/schema/idp.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { closeGate, GATE_FUNCTION, ORIGIN, oauthKit, queryOf } from "../helpers/oauth.js";

// Revocation racing issuance. The plugin rotates a refresh token in two
// statements of its own (the old row marked used, then the new row inserted),
// and stores consents and codes on its own connection, so a revocation can
// commit in between. Whatever the interleaving, no token, refresh token or
// consent a revocation was meant to end may outlive it. The gates below stop
// the plugin (or the revocation) at the worst moment, so each test runs the
// race the same way every time; the last test runs it unpaced, many times.

const REFRESH_INSERT = 7001;
const SESSION_DELETE = 7002;
const CONSENT_INSERT = 7003;

let t: TestApp;
let kit: ReturnType<typeof oauthKit>;
let firstParty: string;
let thirdParty: string;
let n = 0;

const refreshTokensOf = (column: "userId" | "clientId", id: string) =>
  t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken[column], id));

async function account() {
  n += 1;
  const username = `racer${n}`;
  const id = (await createUser(t, { username, password: SECRETS.first, roles: ["dispatcher"] })).id;
  const sessionToken = await kit.issueSession(id);
  return { id, username, sessionToken, cookie: kit.idpCookie(sessionToken) };
}

const signOut = (sessionToken: string) =>
  t.db.delete(sessionTable).where(eq(sessionTable.token, sessionToken));

const revocations = {
  "user sessions revoke": (username: string) => cli(t, ["user", "sessions", "revoke", username]),
  "user password set": (username: string) =>
    cli(t, ["user", "password", "set", username, "--password-file", "-"], { stdin: SECRETS.second }),
};

async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

// Whatever the response, nothing the user held survives, and a refresh token it
// handed out does not work.
async function nothingSurvives(
  userId: string,
  clientId: string,
  result: { res: Response; body: Record<string, unknown> },
) {
  expect(await refreshTokensOf("userId", userId)).toEqual([]);
  if (typeof result.body.refresh_token === "string") {
    expect((await kit.refresh(result.body.refresh_token, clientId)).res.status).toBe(400);
  }
}

beforeAll(async () => {
  t = await testApp({ CORS_ORIGINS: "https://app.example.com" });
  kit = oauthKit(t);
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  firstParty = (await kit.client({ authMethod: "none", firstParty: true })).clientId;
  thirdParty = (await kit.client({ authMethod: "none" })).clientId;
  await t.db.execute(GATE_FUNCTION);
  await t.db.execute(
    sql.raw(`create trigger test_gate_refresh before insert on oauth_refresh_token
      for each row execute function test_gate('${REFRESH_INSERT}')`),
  );
  await t.db.execute(
    sql.raw(`create trigger test_gate_session before delete on session
      for each statement execute function test_gate('${SESSION_DELETE}')`),
  );
  await t.db.execute(
    sql.raw(`create trigger test_gate_consent before insert on oauth_consent
      for each row execute function test_gate('${CONSENT_INSERT}')`),
  );
});
afterAll(async () => {
  await t.stop();
});

describe("a refresh racing a revocation", () => {
  it.each(Object.keys(revocations) as (keyof typeof revocations)[])(
    "leaves no working refresh token after %s, once signed out",
    async (kind) => {
      const user = await account();
      const tokens = await kit.codeFlow({
        cookie: user.cookie,
        scope: "offline_access olliefms:trips:read",
        clientId: firstParty,
      });
      // Signed out: the refresh token's session_id is now null.
      await signOut(user.sessionToken);
      const gate = await closeGate(t.pool, REFRESH_INSERT);
      const pending = kit.refresh(tokens.refresh_token ?? "", firstParty);
      // The old row is marked used; the new one waits at the gate.
      await gate.waiting();
      expect((await revocations[kind](user.username)).code).toBe(0);
      await gate.open();
      const result = await pending;
      expect(result.res.status).toBe(400);
      expect(result.body.error).toBe("invalid_grant");
      await nothingSurvives(user.id, firstParty, result);
    },
  );

  it("leaves no working refresh token while the session is live", async () => {
    const user = await account();
    const tokens = await kit.codeFlow({
      cookie: user.cookie,
      scope: "offline_access olliefms:trips:read",
      clientId: firstParty,
    });
    const gate = await closeGate(t.pool, REFRESH_INSERT);
    const pending = kit.refresh(tokens.refresh_token ?? "", firstParty);
    await gate.waiting();
    expect((await revocations["user sessions revoke"](user.username)).code).toBe(0);
    await gate.open();
    const result = await pending;
    expect(result.res.status).not.toBe(200);
    await nothingSurvives(user.id, firstParty, result);
  });

  it("leaves no working refresh token over many unpaced trials", async () => {
    const survivors: number[] = [];
    const TRIALS = 60;
    // How long a refresh takes here, so the revocation can land anywhere in it.
    const probe = await account();
    const probeTokens = await kit.codeFlow({
      cookie: probe.cookie,
      scope: "offline_access olliefms:trips:read",
      clientId: firstParty,
    });
    const t0 = performance.now();
    await kit.refresh(probeTokens.refresh_token ?? "", firstParty);
    const span = Math.max(2, performance.now() - t0);
    for (let trial = 0; trial < TRIALS; trial++) {
      const user = await account();
      const tokens = await kit.codeFlow({
        cookie: user.cookie,
        scope: "offline_access olliefms:trips:read",
        clientId: firstParty,
      });
      await signOut(user.sessionToken);
      const delay = (span * trial) / TRIALS;
      const [result] = await Promise.all([
        kit.refresh(tokens.refresh_token ?? "", firstParty),
        new Promise((resolve) => setTimeout(resolve, delay)).then(() =>
          t.db.transaction((tx) => revokeUserCredentials(tx, user.id)),
        ),
      ]);
      const left = await refreshTokensOf("userId", user.id);
      const next =
        typeof result.body.refresh_token === "string"
          ? (await kit.refresh(result.body.refresh_token, firstParty)).res.status
          : 400;
      if (left.length > 0 || next === 200) survivors.push(trial);
    }
    expect(survivors).toEqual([]);
  });
});

describe("a code exchange racing a revocation", () => {
  it("leaves no refresh token when the revocation is half done", async () => {
    const user = await account();
    const form = await kit.code({
      cookie: user.cookie,
      scope: "offline_access olliefms:trips:read",
      clientId: firstParty,
    });
    // The revocation stops just before it deletes the sessions.
    const gate = await closeGate(t.pool, SESSION_DELETE);
    const revocation = revocations["user sessions revoke"](user.username);
    await gate.waiting();
    let settled = false;
    const exchange = kit.tokenRequest(form).finally(() => {
      settled = true;
    });
    await until(async () => settled || (await refreshTokensOf("userId", user.id)).length > 0);
    await gate.open();
    expect((await revocation).code).toBe(0);
    const result = await exchange;
    expect(result.res.status).not.toBe(200);
    await nothingSurvives(user.id, firstParty, result);
  });
});

describe("a consent racing a disable", () => {
  it("leaves the disabled account no consent", async () => {
    const user = await account();
    const location = await kit.authorize({
      clientId: thirdParty,
      scope: "openid olliefms:trips:read",
      cookie: user.cookie,
      challenge: "x".repeat(43),
    });
    expect(location.startsWith("/idp/consent?")).toBe(true);
    // The consent page, answered as a browser answers it.
    const page = await t.app.request(location, { headers: { cookie: user.cookie } });
    const text = await page.text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(text)?.[1] ?? "";
    const scope = /name="scope" value="([^"]*)"/.exec(text)?.[1] ?? "";
    const gate = await closeGate(t.pool, CONSENT_INSERT);
    const pending = t.app.request("/idp/consent", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: user.cookie, origin: ORIGIN },
      body: new URLSearchParams({
        oauth_query: location.slice("/idp/consent?".length),
        csrf,
        scope,
        decision: "accept",
      }).toString(),
    });
    await gate.waiting();
    expect((await cli(t, ["user", "disable", user.username])).code).toBe(0);
    await gate.open();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(queryOf(res.headers.get("location") ?? "/").get("code")).toBeNull();
    expect(await t.db.select().from(oauthConsent).where(eq(oauthConsent.userId, user.id))).toEqual([]);
  });
});

describe("a refresh racing a client disable", () => {
  it("restores nothing when the client is enabled again", async () => {
    const user = await account();
    const made = (await kit.client({ authMethod: "none", firstParty: true })).clientId;
    const tokens = await kit.codeFlow({
      cookie: user.cookie,
      scope: "offline_access olliefms:trips:read",
      clientId: made,
    });
    const gate = await closeGate(t.pool, REFRESH_INSERT);
    const pending = kit.refresh(tokens.refresh_token ?? "", made);
    await gate.waiting();
    expect((await cli(t, ["idp", "client", "disable", made])).code).toBe(0);
    await gate.open();
    const result = await pending;
    expect(result.res.status).toBe(400);
    expect((await cli(t, ["idp", "client", "enable", made])).code).toBe(0);
    expect(await refreshTokensOf("clientId", made)).toEqual([]);
    if (typeof result.body.refresh_token === "string") {
      expect((await kit.refresh(result.body.refresh_token, made)).res.status).toBe(400);
    }
    // The stored hash of the presented token is gone too.
    const presented = await t.db
      .select()
      .from(oauthRefreshToken)
      .where(eq(oauthRefreshToken.token, hashSecret(tokens.refresh_token ?? "")));
    expect(presented).toEqual([]);
  });
});
