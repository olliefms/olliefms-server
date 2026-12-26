import { createHash, randomBytes } from "node:crypto";
import { and, eq, like, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  account,
  accountLink,
  authFailure,
  authKnownNetwork,
  passkey as passkeyTable,
  session as sessionTable,
  user as userTable,
  verification,
} from "../../src/db/schema/auth.js";
import { oauthConsent, oauthRefreshToken } from "../../src/db/schema/idp.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { setLimiterClock } from "../../src/idp/accountLimit.js";
import { type ClientSpec, registerClient } from "../../src/idp/clients.js";
import { Csrf } from "../../src/idp/csrf.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashToken } from "../../src/idp/links.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { closeGate, GATE_FUNCTION, oauthKit } from "../helpers/oauth.js";
import { accessTokenFor } from "../helpers/tokens.js";
import {
  authenticationResponse,
  createSoftwarePasskey,
  type RegistrationOptions,
  registrationResponse,
  type SoftwarePasskey,
  storedPublicKey,
} from "../helpers/webauthn.js";

// One-time links: issued by the CLI (here) and the admin API
// (admin-users.test.ts), redeemed on the IdP's pages, driven as a browser
// drives them (a cookie jar, no browser). The token rides in the URL's
// fragment, which a browser never sends; the page's script moves it into the
// form, so these tests post it as that script would.

const ORIGIN = "http://localhost:3000";
const REDIRECT = "https://app.example.com/callback";
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
  "form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

let t: TestApp;
let danaId: string;
let firstParty: string;
let limiterNow = Date.now();

const unescapeHtml = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
const field = (page: string, name: string) =>
  unescapeHtml(new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "");

class Browser {
  cookies = new Map<string, string>();
  cookieHeader() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  take(res: Response) {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      this.cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  }
  async get(path: string) {
    const res = await t.app.request(`${ORIGIN}${path}`, { headers: { cookie: this.cookieHeader() } });
    this.take(res);
    return res;
  }
  async post(path: string, form: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await t.app.request(
      `${ORIGIN}${path}`,
      {
        method: "POST",
        headers: {
          cookie: this.cookieHeader(),
          "content-type": "application/x-www-form-urlencoded",
          origin: ORIGIN,
          ...headers,
        },
        body: new URLSearchParams(form).toString(),
      },
      from("203.0.113.9"),
    );
    this.take(res);
    return res;
  }
}

const tokenOf = (url: string) => url.split("#")[1] ?? "";

async function resetLink(user = "dana", extra: string[] = []) {
  const res = await cli(t, ["user", "password", "reset-link", user, ...extra, "--json"]);
  expect(res.code, res.stderr).toBe(0);
  const out = res.json() as { url: string; expiresAt: string };
  return { ...out, token: tokenOf(out.url) };
}

async function enrolLink(user = "dana") {
  const res = await cli(t, ["user", "passkey", "reset", user, "--link", "--json"]);
  expect(res.code, res.stderr).toBe(0);
  const out = res.json() as { url: string; passkeysDeleted: number };
  return { ...out, token: tokenOf(out.url) };
}

// The reset page as the script leaves it: its CSRF token, and the link's.
async function resetForm(b: Browser) {
  const page = await b.get("/idp/account/reset");
  expect(page.status).toBe(200);
  const text = await page.text();
  return { page, text, csrf: field(text, "csrf") };
}

async function redeemReset(token: string, password: string, confirm = password, b = new Browser()) {
  const { csrf } = await resetForm(b);
  return b.post("/idp/account/reset", { csrf, token, password, confirm });
}

const linkRows = (userId = danaId) => t.db.select().from(accountLink).where(eq(accountLink.userId, userId));

async function expectInvalid(res: Response) {
  expect(res.status).toBe(400);
  expect(await res.text()).toContain("This link has expired, was already used");
}

// Through the sign-in page, as #15 tests it: the user's password signs in.
async function pageSignIn(username: string, password: string) {
  limiterNow += 60_000;
  const b = new Browser();
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: firstParty,
    redirect_uri: REDIRECT,
    scope: "openid olliefms:trips:read",
    state: "s",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: ORIGIN,
  });
  const start = await b.get(`/idp/oauth2/authorize?${params}`);
  const signInPage = await b.get(start.headers.get("location") ?? "");
  const text = await signInPage.text();
  return { b, text, oauthQuery: field(text, "oauth_query"), csrf: field(text, "csrf"), username, password };
}

async function passwordSignIn(username: string, password: string) {
  const s = await pageSignIn(username, password);
  return s.b.post("/idp/sign-in", {
    oauth_query: s.oauthQuery,
    csrf: s.csrf,
    method: "password",
    username,
    password,
  });
}

beforeAll(async () => {
  t = await testApp();
  danaId = (
    await createUser(t, {
      username: "dana",
      password: SECRETS.first,
      roles: ["dispatcher"],
      email: "dana@example.com",
    })
  ).id;
  await createUser(t, { username: "olive", password: SECRETS.first, roles: ["owner"] });
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  firstParty = (
    await t.db.transaction((tx) =>
      registerClient(tx, ORIGIN, {
        name: "app",
        redirectUris: [REDIRECT],
        postLogoutRedirectUris: [],
        authMethod: "none",
        scopes: null,
        firstParty: true,
      } satisfies ClientSpec),
    )
  ).clientId;
  setLimiterClock(() => new Date(limiterNow));
});
afterEach(async () => {
  await t.db.delete(authFailure);
  limiterNow += 3_600_000;
});
afterAll(async () => {
  setLimiterClock(undefined);
  await t.stop();
});

describe("user password reset-link", () => {
  it("prints the link once, stores only its hash, and audits it without the token", async () => {
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["user", "password", "reset-link", "dana", "--json"]),
    );
    expect(result.code).toBe(0);
    const out = result.json() as { url: string; expiresAt: string; purpose: string };
    expect(out.url).toMatch(/^http:\/\/localhost:3000\/idp\/account\/reset#[A-Za-z0-9_-]{43}$/);
    expect(out.purpose).toBe("password-reset");
    const token = tokenOf(out.url);
    const [row] = await linkRows();
    expect(row).toMatchObject({
      purpose: "password-reset",
      tokenHash: hashToken(token),
      createdByPrincipalId: null,
    });
    // An hour, the default.
    expect(Math.abs((row?.expiresAt.getTime() ?? 0) - Date.now() - 3_600_000)).toBeLessThan(60_000);
    expect(rows).toMatchObject([
      {
        command: "user password reset-link",
        result: "ok",
        target: danaId,
        detail: { userId: danaId, username: "dana", purpose: "password-reset", linkId: row?.id },
      },
    ]);
    const stored = JSON.stringify(rows);
    expect(stored).not.toContain(token);
    expect(stored).not.toContain("/account/reset");
  });

  it("bounds --ttl to 5 minutes to 72 hours", async () => {
    for (const bad of ["4m", "73h", "1", "1w", "-1h"]) {
      expect((await cli(t, ["user", "password", "reset-link", "dana", "--ttl", bad])).code).toBe(2);
    }
    const { expiresAt } = await resetLink("dana", ["--ttl", "72h"]);
    expect(Math.abs(new Date(expiresAt).getTime() - Date.now() - 72 * 3_600_000)).toBeLessThan(60_000);
  });

  it("is refused while local sign-in is off, and for an account that is not active", async () => {
    const off = await cli(t, ["user", "password", "reset-link", "dana"], {
      env: { AUTH_LOCAL_SIGNIN: "false" },
    });
    expect(off.code).toBe(4);
    expect(off.stderr).toContain("AUTH_LOCAL_SIGNIN is false");
    await createUser(t, { username: "ivan", password: SECRETS.first, roles: ["driver"] });
    expect((await cli(t, ["user", "disable", "ivan"])).code).toBe(0);
    const inactive = await cli(t, ["user", "password", "reset-link", "ivan"]);
    expect(inactive.code).toBe(4);
    expect(inactive.stderr).toContain("not active");
  });
});

describe("the password reset page", () => {
  it("is served with the pages' headers, its own script, and never the token", async () => {
    const b = new Browser();
    const { page, text } = await resetForm(b);
    expect(page.headers.get("content-security-policy")).toBe(CSP);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(text.match(/<script[^>]*>/gi)).toEqual(['<script src="/idp/assets/link.js" defer>']);
    expect(text).not.toMatch(/\son[a-z]+\s*=/i);
    expect(text).not.toMatch(/\sstyle\s*=/i);
    expect(field(text, "token")).toBe("");
    expect(b.cookies.size).toBe(1);
    const script = await t.app.request(`${ORIGIN}/idp/assets/link.js`);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const body = await script.text();
    expect(body).toContain("history.replaceState");
    expect(body).toContain("/idp/account/enrol/options");
  });

  it("sets the password, signs the user out everywhere, clears the limiter and spends the link", async () => {
    const session = await oauthKit(t).issueSession(danaId);
    await t.db.insert(oauthRefreshToken).values({
      token: hashSecret(randomBytes(16).toString("hex")),
      clientId: firstParty,
      userId: danaId,
      scopes: ["offline_access"],
      createdAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await t.db
      .insert(oauthConsent)
      .values({ clientId: firstParty, userId: danaId, scopes: ["openid"], createdAt: new Date() });
    await t.db
      .insert(authFailure)
      .values({ key: "name:dana", failures: 3, nextAllowedAt: new Date(Date.now() + 600_000) });
    await t.db
      .insert(authKnownNetwork)
      .values({ key: "name:dana net:203.0.113.0/24", userId: danaId, lastSignInAt: new Date() });
    const { token } = await resetLink();
    const enrol = await t.db.select().from(accountLink).where(eq(accountLink.userId, danaId));
    expect(enrol).toHaveLength(1);
    const { result: res, rows } = await auditDuring(t, () => redeemReset(token, SECRETS.second));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/idp/account/done?purpose=password-reset");
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.token, session))).toEqual([]);
    expect(await t.db.select().from(oauthRefreshToken).where(eq(oauthRefreshToken.userId, danaId))).toEqual(
      [],
    );
    // Consents stay, as with `user password set`; known networks go.
    expect(await t.db.select().from(oauthConsent).where(eq(oauthConsent.userId, danaId))).toHaveLength(1);
    expect(await t.db.select().from(authKnownNetwork).where(eq(authKnownNetwork.userId, danaId))).toEqual([]);
    expect(await t.db.select().from(authFailure).where(eq(authFailure.key, "name:dana"))).toEqual([]);
    expect(await linkRows()).toEqual([]);
    const [principal] = await t.db.select().from(principalTable).where(eq(principalTable.id, danaId));
    expect(rows).toMatchObject([
      {
        command: "user link redeem",
        osUser: "(server)",
        actorPrincipalId: principal?.id,
        result: "ok",
        target: danaId,
        detail: { userId: danaId, purpose: "password-reset", revoked: { sessions: 1, refreshTokens: 1 } },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(token);
    // The new password signs in through the sign-in page; the old one does not.
    const wrong = await passwordSignIn("dana", SECRETS.first);
    expect(wrong.status).toBe(401);
    const right = await passwordSignIn("dana", SECRETS.second);
    expect(right.status).toBe(200);
    expect(right.headers.get("location")).toContain("code=");
    await t.db.delete(oauthConsent).where(eq(oauthConsent.userId, danaId));
    // Back to the first password for the other tests.
    const back = await resetLink();
    expect((await redeemReset(back.token, SECRETS.first)).status).toBe(303);
  });

  it("works once", async () => {
    const { token } = await resetLink();
    expect((await redeemReset(token, SECRETS.second)).status).toBe(303);
    await expectInvalid(await redeemReset(token, SECRETS.first));
    const back = await resetLink();
    expect((await redeemReset(back.token, SECRETS.first)).status).toBe(303);
  });

  it("refuses an expired link, a replaced one, and one of the other purpose, with one page", async () => {
    // First: issuing it (passkey reset --link) signs dana out, ending reset links.
    const enrol = await enrolLink();
    const expired = await resetLink();
    await t.db
      .update(accountLink)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(and(eq(accountLink.userId, danaId), eq(accountLink.purpose, "password-reset")));
    await expectInvalid(await redeemReset(expired.token, SECRETS.second));
    const first = await resetLink();
    const second = await resetLink();
    await expectInvalid(await redeemReset(first.token, SECRETS.second));
    await expectInvalid(await redeemReset(enrol.token, SECRETS.second));
    await expectInvalid(await redeemReset(randomBytes(32).toString("base64url"), SECRETS.second));
    // The live one still works.
    expect((await redeemReset(second.token, SECRETS.first)).status).toBe(303);
  });

  it.each([
    ["user sessions revoke", ["user", "sessions", "revoke", "dana"]],
    ["user disable", ["user", "disable", "dana"]],
    ["principal disable", ["principal", "disable", "dana-principal"]],
    ["user password set", ["user", "password", "set", "dana", "--password-file", "-"]],
  ])("is ended by %s", async (_, argv) => {
    const { token } = await resetLink();
    const args = argv.map((a) => (a === "dana-principal" ? danaId : a));
    const res = await cli(t, args, { stdin: SECRETS.first });
    expect(res.code, res.stderr).toBe(0);
    expect(await linkRows()).toEqual([]);
    await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, danaId));
    await t.db.update(principalTable).set({ status: "active" }).where(eq(principalTable.id, danaId));
    await expectInvalid(await redeemReset(token, SECRETS.second));
  });

  it("refuses an account that is no longer active with the same page, and keeps the link", async () => {
    const { token } = await resetLink();
    await t.db.update(principalTable).set({ status: "disabled" }).where(eq(principalTable.id, danaId));
    try {
      await expectInvalid(await redeemReset(token, SECRETS.second));
      expect(await linkRows()).toHaveLength(1);
    } finally {
      await t.db.update(principalTable).set({ status: "active" }).where(eq(principalTable.id, danaId));
    }
    expect((await redeemReset(token, SECRETS.first)).status).toBe(303);
  });

  it("asks again for a mismatch or a password out of bounds, without spending the link", async () => {
    const { token } = await resetLink();
    const mismatch = await redeemReset(token, SECRETS.second, SECRETS.third);
    expect(mismatch.status).toBe(400);
    const text = await mismatch.text();
    expect(text).toContain("not the same");
    // Shown again with the link's token, since its fragment is gone by then.
    expect(field(text, "token")).toBe(token);
    expect((await redeemReset(token, "short")).status).toBe(400);
    expect((await redeemReset(token, "x".repeat(200))).status).toBe(400);
    expect(await linkRows()).toHaveLength(1);
    expect((await redeemReset(token, SECRETS.first)).status).toBe(303);
  });

  it("refuses a missing, null or foreign Origin, a bad CSRF token, and a sign-in page's token", async () => {
    const { token } = await resetLink();
    const b = new Browser();
    const { csrf } = await resetForm(b);
    const form = { csrf, token, password: SECRETS.second, confirm: SECRETS.second };
    for (const origin of ["null", "https://evil.example.com"]) {
      expect((await b.post("/idp/account/reset", form, { origin })).status).toBe(403);
    }
    const noOrigin = await t.app.request(`${ORIGIN}/idp/account/reset`, {
      method: "POST",
      headers: { cookie: b.cookieHeader(), "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    });
    expect(noOrigin.status).toBe(403);
    expect((await b.post("/idp/account/reset", { ...form, csrf: "x".repeat(43) })).status).toBe(403);
    // The same cookie's token under the sign-in label is no good here.
    const cookieValue = [...b.cookies.values()][0] ?? "";
    const signInToken = new Csrf(t.config.authSecret).preSessionToken(cookieValue);
    expect((await b.post("/idp/account/reset", { ...form, csrf: signInToken })).status).toBe(403);
    expect(await linkRows()).toHaveLength(1);
    expect(
      (await b.post("/idp/account/reset", { ...form, password: SECRETS.first, confirm: SECRETS.first }))
        .status,
    ).toBe(303);
  });

  it("refuses an unknown field, a repeated one or an oversized form before any lookup", async () => {
    const { token } = await resetLink();
    const b = new Browser();
    const { csrf } = await resetForm(b);
    const form = { csrf, token, password: SECRETS.second, confirm: SECRETS.second };
    await expectInvalid(await b.post("/idp/account/reset", { ...form, extra: "1" }));
    await expectInvalid(await b.post("/idp/account/reset", { ...form, confirm: "x".repeat(9000) }));
    const repeated = await t.app.request(`${ORIGIN}/idp/account/reset`, {
      method: "POST",
      headers: {
        cookie: b.cookieHeader(),
        origin: ORIGIN,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: `${new URLSearchParams(form)}&token=${token}`,
    });
    await expectInvalid(repeated);
    expect(await linkRows()).toHaveLength(1);
    await cli(t, ["user", "sessions", "revoke", "dana"]);
  });

  it("re-checks the account under its lock: one disabled after the lookup is refused", async () => {
    const { token } = await resetLink();
    const hashOf = async () =>
      (await t.db.select({ password: account.password }).from(account).where(eq(account.userId, danaId)))[0]
        ?.password;
    const before = await hashOf();
    // Holds the user row, so the redemption's transaction waits at its first
    // lock after the link and the account were looked up and the password hashed.
    const holder = await t.pool.connect();
    try {
      await holder.query("begin");
      await holder.query(`select id from "user" where id = $1 for update`, [danaId]);
      const redeeming = redeemReset(token, SECRETS.second);
      for (let i = 0; ; i++) {
        const { rows } = await t.pool.query<{ n: string }>(
          "select count(*) as n from pg_locks where locktype = 'transactionid' and not granted",
        );
        if (Number(rows[0]?.n) > 0) break;
        if (i > 400) throw new Error("the redemption never waited");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // Disabled without a sign-out, so only the status re-check can refuse it.
      await holder.query(`update "user" set status = 'disabled' where id = $1`, [danaId]);
      await holder.query("commit");
      await expectInvalid(await redeeming);
      expect(await linkRows()).toHaveLength(1);
    } finally {
      holder.release();
      await t.db.update(userTable).set({ status: "active" }).where(eq(userTable.id, danaId));
    }
    expect(await hashOf()).toBe(before);
    expect((await redeemReset(token, SECRETS.first)).status).toBe(303);
  });

  it("names the account a live link is for, and refuses every other token alike", async () => {
    const b = new Browser();
    const { text, csrf } = await resetForm(b);
    // Nothing can be submitted until the script has a token.
    expect(text).toContain('<button type="submit" id="reset-submit" disabled>');
    expect(text).toContain('id="link-account"');
    const { token } = await resetLink();
    const named = await b.post("/idp/account/reset/account", { csrf, token });
    expect(named.status).toBe(200);
    expect(named.headers.get("cache-control")).toBe("no-store");
    expect(await named.json()).toEqual({ username: "dana" });
    const refusals: Array<[string, number]> = [];
    const enrol = await enrolLink("olive");
    for (const other of [randomBytes(32).toString("base64url"), "short", enrol.token]) {
      const res = await b.post("/idp/account/reset/account", { csrf, token: other });
      refusals.push([await res.text(), res.status]);
    }
    expect(new Set(refusals.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(refusals[0]?.[1]).toBe(400);
    expect(
      (await b.post("/idp/account/reset/account", { csrf, token }, { origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect((await b.post("/idp/account/reset/account", { csrf: "x".repeat(43), token })).status).toBe(403);
    // Not spent by naming it.
    expect(await linkRows()).toHaveLength(1);
    await cli(t, ["user", "sessions", "revoke", "olive"]);
  });
});

describe("passkey enrolment links", () => {
  async function enrolForm(b: Browser) {
    const page = await b.get("/idp/account/enrol");
    expect(page.status).toBe(200);
    const text = await page.text();
    return { text, csrf: field(text, "csrf") };
  }

  async function options(b: Browser, csrf: string, token: string) {
    return b.post("/idp/account/enrol/options", { csrf, token });
  }

  async function enrol(token: string, key: SoftwarePasskey, reg: RegistrationOptions = {}, name = "laptop") {
    const b = new Browser();
    const { csrf } = await enrolForm(b);
    const res = await options(b, csrf, token);
    expect(res.status).toBe(200);
    const opts = (await res.json()) as { challenge: string };
    const answer = registrationResponse(key, opts.challenge, { flags: 0x45, ...reg });
    return {
      b,
      csrf,
      answer,
      res: await b.post("/idp/account/enrol", {
        csrf,
        token,
        name,
        passkey_response: JSON.stringify(answer),
      }),
    };
  }

  it("deletes the old passkeys, prints a link, and the link enrols a passkey sign-in accepts", async () => {
    const old = createSoftwarePasskey();
    await t.db.insert(passkeyTable).values({
      userId: danaId,
      credentialID: old.id,
      publicKey: "AA==",
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: new Date(),
    });
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["user", "passkey", "reset", "dana", "--link", "--json"]),
    );
    const out = result.json() as { url: string; passkeysDeleted: number; expiresAt: string };
    expect(out.passkeysDeleted).toBe(1);
    expect(out.url).toMatch(/^http:\/\/localhost:3000\/idp\/account\/enrol#[A-Za-z0-9_-]{43}$/);
    expect(rows).toMatchObject([
      { command: "user passkey reset", detail: { passkeysDeleted: 1, purpose: "passkey-enrol" } },
    ]);
    expect(JSON.stringify(rows)).not.toContain(tokenOf(out.url));

    const b = new Browser();
    const { csrf } = await enrolForm(b);
    const res = await options(b, csrf, tokenOf(out.url));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const opts = (await res.json()) as {
      challenge: string;
      rp: { id: string; name: string };
      user: { name: string };
      authenticatorSelection: { residentKey: string; userVerification: string };
      pubKeyCredParams: Array<{ alg: number }>;
    };
    expect(opts.rp).toEqual({ id: "localhost", name: "OllieFMS" });
    expect(opts.user.name).toBe("dana");
    expect(opts.authenticatorSelection).toMatchObject({
      residentKey: "required",
      userVerification: "required",
    });
    expect(opts.pubKeyCredParams.map((p) => p.alg)).toEqual([-49, -48, -35, -36, -7, -257]);

    const key = createSoftwarePasskey();
    const answer = registrationResponse(key, opts.challenge, { flags: 0x45 });
    const { result: done, rows: redeemed } = await auditDuring(t, () =>
      b.post("/idp/account/enrol", {
        csrf,
        token: tokenOf(out.url),
        name: "laptop",
        passkey_response: JSON.stringify(answer),
      }),
    );
    expect(done.status).toBe(303);
    expect(done.headers.get("location")).toBe("/idp/account/done?purpose=passkey-enrol");
    const [row] = await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id));
    expect(row).toMatchObject({ userId: danaId, name: "laptop", counter: 0, deviceType: "singleDevice" });
    expect(redeemed).toMatchObject([
      { command: "user link redeem", detail: { purpose: "passkey-enrol", passkeyId: row?.id } },
    ]);
    expect(await linkRows()).toEqual([]);

    // The admin API lists it for an administrator.
    const listed = await t.app.request(`/v1/users/${danaId}/credentials`, {
      headers: (await accessTokenFor(t, "olive")).headers,
    });
    expect(((await listed.json()) as { items: Array<{ id: string }> }).items.map((p) => p.id)).toContain(
      row?.id,
    );

    // And #15's sign-in page signs in with it.
    const s = await pageSignIn("dana", "");
    const challengeRes = await s.b.post("/idp/sign-in/passkey-options", { csrf: s.csrf });
    const challenge = ((await challengeRes.json()) as { challenge: string }).challenge;
    const signedIn = await s.b.post("/idp/sign-in", {
      oauth_query: s.oauthQuery,
      csrf: s.csrf,
      method: "passkey",
      passkey_response: JSON.stringify(authenticationResponse(key, challenge, { flags: 0x05, counter: 1 })),
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get("location")).toContain("code=");
    await t.db.delete(passkeyTable).where(eq(passkeyTable.userId, danaId));
  });

  it("needs a live link for options, and binds the challenge to that link, once", async () => {
    const b = new Browser();
    const { csrf } = await enrolForm(b);
    expect((await options(b, csrf, randomBytes(32).toString("base64url"))).status).toBe(400);
    const reset = await resetLink();
    expect((await options(b, csrf, reset.token)).status).toBe(400);
    expect(
      (await b.post("/idp/account/enrol/options", { csrf, token: reset.token }, { origin: "null" })).status,
    ).toBe(403);
    expect((await options(b, "x".repeat(43), reset.token)).status).toBe(403);

    // A challenge made for one link does not serve another.
    const first = await enrolLink();
    const firstOptions = (await (await options(b, csrf, first.token)).json()) as { challenge: string };
    const second = await enrolLink("olive");
    const key = createSoftwarePasskey();
    const crossed = await b.post("/idp/account/enrol", {
      csrf,
      token: second.token,
      passkey_response: JSON.stringify(registrationResponse(key, firstOptions.challenge, { flags: 0x45 })),
    });
    expect(crossed.status).toBe(400);
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id))).toEqual([]);
    // The challenge was spent by that attempt: it cannot be answered again.
    const again = await b.post("/idp/account/enrol", {
      csrf,
      token: first.token,
      passkey_response: JSON.stringify(registrationResponse(key, firstOptions.challenge, { flags: 0x45 })),
    });
    expect(again.status).toBe(400);
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id))).toEqual([]);
    // The links themselves are still live.
    expect((await enrol(first.token, key)).res.status).toBe(303);
    expect((await enrol(second.token, createSoftwarePasskey())).res.status).toBe(303);
    await t.db.delete(passkeyTable);
  });

  it.each(["ES384", "ML-DSA-65"] as const)("enrols a passkey of %s", async (alg) => {
    const key = createSoftwarePasskey(alg);
    expect((await enrol((await enrolLink()).token, key)).res.status).toBe(303);
    const [row] = await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id));
    expect(row?.publicKey).toBe(storedPublicKey(key));
    await t.db.delete(passkeyTable);
  });

  it("refuses an answer without user verification, or from another origin", async () => {
    const link = await enrolLink();
    const key = createSoftwarePasskey();
    expect((await enrol(link.token, key, { flags: 0x41 })).res.status).toBe(400);
    expect((await enrol(link.token, key, { origin: "https://evil.example.com" })).res.status).toBe(400);
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, danaId))).toEqual([]);
    expect(await linkRows()).toHaveLength(1);
    expect((await enrol(link.token, key)).res.status).toBe(303);
    // Spent: no options for it any more.
    const b = new Browser();
    const { csrf } = await enrolForm(b);
    expect((await options(b, csrf, link.token)).status).toBe(400);
    await t.db.delete(passkeyTable);
  });

  it("refuses a credential already registered, cleanly, and keeps the link", async () => {
    const key = createSoftwarePasskey();
    const first = await enrolLink("olive");
    expect((await enrol(first.token, key)).res.status).toBe(303);
    const link = await enrolLink();
    const { res } = await enrol(link.token, key);
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("already registered");
    expect(await linkRows()).toHaveLength(1);
    await t.db.delete(passkeyTable);
    await cli(t, ["user", "sessions", "revoke", "dana"]);
  });

  // Ported from the removed /v1/auth passkey registration (#18): a second
  // registration of one credential that passed the check meets the unique
  // index, and is answered as the check answers it.
  it("answers a registration that races past the duplicate check as the check does", async () => {
    const GATE = 7_401_777;
    const key = createSoftwarePasskey();
    const link = await enrolLink();
    await t.db.execute(GATE_FUNCTION);
    await t.db.execute(
      sql.raw(
        `create trigger passkey_gate before insert on passkey for each row execute function test_gate('${GATE}')`,
      ),
    );
    const gate = await closeGate(t.pool, GATE);
    let opened = false;
    try {
      const raced = enrol(link.token, key);
      await gate.waiting();
      // The other registration commits while this one waits at its insert.
      // As the superuser: only it may skip the gate's trigger.
      const other = new pg.Client({ connectionString: t.adminUrl });
      await other.connect();
      try {
        await other.query("begin");
        await other.query("set local session_replication_role = replica");
        await other.query("select set_config('app.tenant_id', $1, true)", [DEFAULT_TENANT_ID]);
        await other.query(
          `insert into passkey (id, user_id, public_key, credential_id, counter, device_type, backed_up)
           values (gen_random_uuid(), $1, 'key', $2, 0, 'singleDevice', false)`,
          [danaId, key.id],
        );
        await other.query("commit");
      } finally {
        await other.end();
      }
      await gate.open();
      opened = true;
      const { res } = await raced;
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("already registered");
      expect(await linkRows()).toHaveLength(1);
    } finally {
      if (!opened) await gate.open();
      await t.db.execute(sql.raw("drop trigger passkey_gate on passkey"));
      await t.db.delete(passkeyTable);
      await cli(t, ["user", "sessions", "revoke", "dana"]);
    }
  });

  it("does not consume anything for a spent link's challenge", async () => {
    const link = await enrolLink();
    await cli(t, ["user", "sessions", "revoke", "dana"]);
    const b = new Browser();
    const { csrf } = await enrolForm(b);
    expect((await options(b, csrf, link.token)).status).toBe(400);
    expect(
      await t.db.select().from(verification).where(like(verification.identifier, "idp-passkey-enrol:%")),
    ).toEqual([]);
  });

  it("stores only a credential whose id is the answer's, and only known transports", async () => {
    const link = await enrolLink();
    const b = new Browser();
    const { csrf } = await enrolForm(b);
    const submit = async (answer: Record<string, unknown>) =>
      b.post("/idp/account/enrol", { csrf, token: link.token, passkey_response: JSON.stringify(answer) });
    const challenge = async () =>
      ((await (await options(b, csrf, link.token)).json()) as { challenge: string }).challenge;

    // The answer names another credential than the one the authenticator made.
    const key = createSoftwarePasskey();
    const decoy = createSoftwarePasskey();
    const swapped = { ...registrationResponse(key, await challenge(), { flags: 0x45 }), id: decoy.id };
    swapped.rawId = decoy.id;
    expect((await submit(swapped)).status).toBe(400);
    // Longer than 1366 base64url characters (1024 bytes).
    const long = { id: randomBytes(1025).toString("base64url"), privateKey: key.privateKey };
    expect((await submit(registrationResponse(long, await challenge(), { flags: 0x45 }))).status).toBe(400);
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, danaId))).toEqual([]);

    const answer = registrationResponse(key, await challenge(), { flags: 0x45 });
    const withTransports = {
      ...answer,
      response: { ...answer.response, transports: ["usb", "telepathy", "hybrid", 7, "usb", "nfc"] },
    };
    expect((await submit(withTransports)).status).toBe(303);
    const [row] = await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id));
    expect(row?.transports).toBe("usb,hybrid,nfc");
    await t.db.delete(passkeyTable);
  });

  it("refuses a passkey name with bidirectional controls or a zero-width space, keeping joiners", async () => {
    const link = await enrolLink();
    for (const name of ["a\u202Eb", "a\u2066b", "a\u200Bb", "a\u200Fb"]) {
      const { res } = await enrol(link.token, createSoftwarePasskey(), {}, name);
      expect(res.status, JSON.stringify(name)).toBe(400);
    }
    expect(await t.db.select().from(passkeyTable).where(eq(passkeyTable.userId, danaId))).toEqual([]);
    const key = createSoftwarePasskey();
    expect((await enrol(link.token, key, {}, "lap\u200Dtop")).res.status).toBe(303);
    const [row] = await t.db.select().from(passkeyTable).where(eq(passkeyTable.credentialID, key.id));
    expect(row?.name).toBe("lap\u200Dtop");
    await t.db.delete(passkeyTable);
  });

  it("puts the account's name in reach of the page: the options name the user", async () => {
    const link = await enrolLink();
    const b = new Browser();
    const { text, csrf } = await enrolForm(b);
    expect(text).toContain('id="link-account"');
    const opts = (await (await options(b, csrf, link.token)).json()) as { user: { name: string } };
    expect(opts.user.name).toBe("dana");
    await cli(t, ["user", "sessions", "revoke", "dana"]);
  });
});

describe("the done page", () => {
  it("says what was done, and nothing from the request", async () => {
    const res = await t.app.request(`${ORIGIN}/idp/account/done?purpose=<b>x</b>`);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain("<b>x");
  });

  it("says to go back to the application when no app's address is known, whatever is asked", async () => {
    for (const app of ["", "&app=office", "&app=https://evil.example/"]) {
      const res = await t.app.request(`${ORIGIN}/idp/account/done?purpose=password-reset${app}`);
      const text = await res.text();
      expect(text, app).toContain("Go back to your application");
      expect(text, app).not.toContain("<a ");
    }
  });
});

describe("links per user", () => {
  it("keeps exactly one link per purpose", async () => {
    // passkey reset --link signs the user out first, which ends a reset link.
    await enrolLink();
    await resetLink();
    await resetLink();
    const rows = await linkRows();
    expect(rows.map((r) => r.purpose).sort()).toEqual(["passkey-enrol", "password-reset"]);
    await cli(t, ["user", "sessions", "revoke", "dana"]);
    expect(
      await t.db
        .select()
        .from(accountLink)
        .where(and(eq(accountLink.userId, danaId))),
    ).toEqual([]);
  });
});
