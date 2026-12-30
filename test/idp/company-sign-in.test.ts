import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { and, eq, sql } from "drizzle-orm";
import { SignJWT, UnsecuredJWT } from "jose";
import Provider from "oidc-provider";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appsPruneHandler } from "../../src/core/auth/companyAppsPrune.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import {
  account as accountTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/auth.js";
import {
  companyIdentity,
  companySessionApps,
  companySignIn,
  companySignInAttempt,
} from "../../src/db/schema/companySignIn.js";
import { principal } from "../../src/db/schema/index.js";
import { DocumentFetchError } from "../../src/http/publicDocument.js";
import { appsFrom, keepApps } from "../../src/idp/companySignIn/apps.js";
import type { ProviderFetch } from "../../src/idp/companySignIn/oidc.js";
import { authorizationUrl, newVerifier, Providers, providerFetch } from "../../src/idp/companySignIn/oidc.js";
import { putCompanySignIn } from "../../src/idp/companySignIn/store.js";
import { setIdpSessionClock } from "../../src/idp/idpClock.js";
import { asSystem, DEFAULT_TENANT_ID } from "../../src/tenancy/context.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli } from "../helpers/cli.js";
import { type CompanyProvider, companyProvider } from "../helpers/companyProvider.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit, pkce, queryOf, REDIRECT, RESOURCE } from "../helpers/oauth.js";
import { accessTokenFor, firstPartyClient } from "../helpers/tokens.js";

// A company's own sign-in server (docs/design/company-sign-in.md): the settings
// over the API, the way there and back as a browser takes it, who is let in as
// whom, and what an answer that is not right leads to.

const ORIGIN = "http://localhost:3000";
const ISSUER = "https://id.acme.test/";
const PASSWORD = "correct horse battery";
const PATH = "/v1/idp/company-sign-in";
const RETURN = `${ORIGIN}/idp/sign-in/company/callback`;
const SECRET = "the-client-secret";
const DAY = 24 * 60 * 60 * 1000;

type Json = Record<string, unknown>;

let t: TestApp;
let acme: CompanyProvider;
let elsewhere: ProviderFetch | null = null;
let owner: Record<string, string>;
let clientId: string;
const ids: Record<string, string> = {};

const field = (page: string, name: string) =>
  (new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "").replaceAll("&amp;", "&");

async function call(method: string, path: string, body?: unknown, headers = owner) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as Json };
}
const slugOf = (r: { body: Json }) => String(r.body.type).split("/").pop();

const settings = (more: Json = {}) => ({
  name: "Acme",
  issuer: ISSUER,
  clientId: "ollie",
  clientSecret: SECRET,
  enabled: true,
  ...more,
});
async function configure(more: Json = {}) {
  const res = await call("PUT", PATH, settings(more));
  expect(res.status, res.text).toBe(200);
  return res.body.settings as Json;
}

class Browser {
  jar = new Map<string, string>();
  verifier = "";
  async send(path: string, form?: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await t.app.request(
      new URL(path, ORIGIN).href,
      {
        method: form ? "POST" : "GET",
        headers: {
          cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "),
          accept: "text/html",
          ...(form ? { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } : {}),
          ...headers,
        },
        ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      },
      from("203.0.113.5"),
    );
    for (const line of res.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      if (/max-age=0/i.test(line)) this.jar.delete(pair.slice(0, at));
      else this.jar.set(pair.slice(0, at), pair.slice(at + 1));
    }
    return { res, text: await res.text(), to: res.headers.get("location") ?? "" };
  }
  async open(extra: Record<string, string> = {}, scope = "openid offline_access olliefms:me:read") {
    const { verifier, challenge } = pkce();
    this.verifier = verifier;
    const { to } = await this.send(
      `/idp/oauth2/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        scope,
        state: "st-1",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: RESOURCE,
        ...extra,
      })}`,
    );
    return to.startsWith("/idp/sign-in") ? this.send(to) : { res: new Response(), text: "", to };
  }
  press(page: string, form: Record<string, string>) {
    return this.send("/idp/sign-in", {
      oauth_query: field(page, "oauth_query"),
      csrf: field(page, "csrf"),
      ...form,
    });
  }
  // To the provider: its address, as the page sends the browser there.
  async leave(extra: Record<string, string> = {}) {
    const page = await this.open(extra);
    expect(page.text).toContain("Sign in with Acme");
    const { res, to } = await this.press(page.text, { method: "company" });
    expect(res.status).toBe(200);
    return to;
  }
  async through(person: Json, provider = acme) {
    return this.send(provider.signIn(await this.leave(), person));
  }
  tokens(to: string) {
    return oauthKit(t).tokenRequest({
      grant_type: "authorization_code",
      code: queryOf(to).get("code") ?? "",
      code_verifier: this.verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
      resource: RESOURCE,
    });
  }
}
const signedIn = (r: { res: Response; to: string }) => r.res.status === 200 && queryOf(r.to).has("code");
const whoIs = async (b: Browser) => {
  const token = decodeURIComponent(b.jar.get("olliefms-idp.session_token") ?? "").split(".")[0] ?? "";
  const [row] = await t.db
    .select({ name: userTable.username })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .where(eq(sessionTable.token, token));
  return row?.name ?? null;
};
const dana = { sub: "u-dana", email: "Dana@acme.test", email_verified: true };

beforeAll(async () => {
  acme = await companyProvider({ issuer: ISSUER, clientId: "ollie", clientSecret: SECRET });
  t = await testApp(
    { MODULES_SECRET_KEY: randomBytes(32).toString("base64") },
    { fetchProvider: (url, request) => (elsewhere ?? acme.fetch)(url, request) },
  );
  const people = { olive: "owner", dana: "dispatcher", drew: "driver", mona: "fleet_manager" } as const;
  for (const [username, role] of Object.entries(people)) {
    const made = await createUser(t, {
      username,
      password: PASSWORD,
      roles: [role],
      email: `${username}@acme.test`,
    });
    ids[username] = made.id;
  }
  clientId = await firstPartyClient(t);
  owner = (await accessTokenFor(t, "olive")).headers;
});
beforeEach(async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await t.db.delete(companyIdentity);
  await t.db.delete(companySignIn);
  await t.db.execute(sql`delete from auth_failure`);
  Object.assign(acme, { down: false, discovery: {}, claims: {}, sign: null, userinfo: null, asked: [] });
});
afterEach(() => {
  elsewhere = null;
  setIdpSessionClock(undefined);
  vi.restoreAllMocks();
});
afterAll(() => t.stop());

describe("the settings", () => {
  it("are none at first, and say what to register at the provider", async () => {
    const { status, body } = await call("GET", PATH);
    expect(status).toBe(200);
    expect(body).toMatchObject({ settings: null, redirectUri: RETURN, canStoreSecret: true, connected: 0 });
  });

  it("are stored with the secret sealed, never answered or audited", async () => {
    const { result, rows } = await auditDuring(t, () =>
      call("PUT", PATH, settings({ issuer: `${ISSUER}.well-known/openid-configuration` })),
    );
    expect(result.body.settings).toMatchObject({
      issuer: ISSUER,
      hasSecret: true,
      required: false,
      matchEmail: true,
      recheckDays: 7,
      provenAt: null,
    });
    const read = await call("GET", PATH);
    const [row] = await t.db.select().from(companySignIn);
    for (const text of [result.text, read.text, JSON.stringify(rows), JSON.stringify(row)]) {
      expect(text).not.toContain(SECRET);
    }
    expect(rows).toMatchObject([
      { command: "company sign-in set", result: "ok", detail: { secretChanged: true } },
    ]);
  });

  it("keep a secret for the same client only", async () => {
    await configure();
    expect((await call("PUT", PATH, settings({ clientSecret: undefined, name: "Acme two" }))).status).toBe(
      200,
    );
    const other = await call("PUT", PATH, settings({ clientSecret: undefined, clientId: "another" }));
    expect([other.status, slugOf(other)]).toEqual([422, "client-secret-needed"]);
    expect((await configure({ clientSecret: null, clientId: "another" })).hasSecret).toBe(false);
  });

  it("are refused for a provider that can't be used, with why", async () => {
    const attempt = async (more: Json = {}) => {
      const res = await call("PUT", PATH, settings(more));
      expect([res.status, slugOf(res)]).toEqual([422, "provider-unusable"]);
      return String(res.body.detail);
    };
    expect(await attempt({ issuer: "http://id.acme.test" })).toContain("https://");
    expect(await attempt({ issuer: "https://localhost:3000/idp" })).toContain("this server itself");
    expect(await attempt({ issuer: "https://id.acme.test/?x=1" })).toContain("no user name, query");
    acme.discovery = { issuer: "https://evil.test/" };
    expect(await attempt()).toContain("another issuer");
    acme.discovery = { token_endpoint: "http://id.acme.test/token" };
    expect(await attempt()).toContain("token_endpoint");
    acme.discovery = { id_token_signing_alg_values_supported: ["HS256"] };
    expect(await attempt()).toContain("signing key");
    acme.down = true;
    expect(await attempt()).toContain("answered 503");
    expect(await t.db.$count(companySignIn)).toBe(0);
  });

  it("can be loosened while the provider is down", async () => {
    await configure();
    acme.down = true;
    expect((await configure({ clientSecret: undefined, matchEmail: false })).matchEmail).toBe(false);
    expect((await configure({ clientSecret: undefined, enabled: false })).enabled).toBe(false);
    expect((await call("PUT", PATH, settings({ clientSecret: undefined }))).status).toBe(422);
  });

  it("belong to administrators who could give every access", async () => {
    const mona = (await accessTokenFor(t, "mona")).headers;
    for (const method of ["GET", "DELETE"])
      expect((await call(method, PATH, undefined, mona)).status).toBe(403);
    expect((await call("PUT", PATH, settings(), mona)).status).toBe(403);
    const narrow = (await accessTokenFor(t, "olive", [SCOPE.systemAdmin])).headers;
    expect(await call("PUT", PATH, settings(), narrow)).toMatchObject({ status: 403 });
  });

  it("go with everybody's connection, when removed", async () => {
    await configure();
    await new Browser().through(dana);
    const gone = await auditDuring(t, () => call("DELETE", PATH));
    expect(gone.result.body).toMatchObject({ settings: null, connected: 0 });
    expect(gone.rows).toMatchObject([{ command: "company sign-in remove", detail: { disconnected: 1 } }]);
    expect((await call("DELETE", PATH)).status).toBe(404);
  });
});

describe("signing in at the company's own server", () => {
  beforeEach(async () => {
    await configure();
  });

  it("lets a person in as the account with their checked address, and by their id from then on", async () => {
    const b = new Browser();
    const { result: back, rows } = await auditDuring(t, () => b.through(dana));
    expect(signedIn(back), back.text).toBe(true);
    expect(await whoIs(b)).toBe("dana");
    expect(rows).toMatchObject([
      { command: "user company sign-in connect", detail: { userId: ids.dana, linkedBy: "email" } },
    ]);
    const { res, body } = await b.tokens(back.to);
    expect(res.status).toBe(200);
    expect(body.refresh_token).toBeTruthy();
    expect(((await call("GET", PATH)).body.settings as Json).provenAt).toBeTruthy();
    expect((await call("GET", `/v1/idp/users/${ids.dana}`)).body.companySignIn).toMatchObject({
      linkedBy: "email",
    });

    // The address moves to somebody else there: the id decides.
    const again = new Browser();
    expect(signedIn(await again.through({ ...dana, email: "drew@acme.test" }))).toBe(true);
    expect(await whoIs(again)).toBe("dana");
    // And whoever has the old one now is nobody known.
    const other = await new Browser().through({ ...dana, sub: "u-new" });
    expect(other.text).toContain("Connect your account");
  });

  it("lets an address open no account that became an administrator's, until they sign in here", async () => {
    await new Browser().through(dana);
    const roles = (list: string[]) => call("PUT", `/v1/idp/users/${ids.dana}/roles`, { roles: list });
    expect((await roles(["owner"])).status).toBe(200);
    try {
      const b = new Browser();
      const page = await b.through(dana);
      expect(page.text).toContain("Connect your account");
      const joined = await b.press(page.text, {
        method: "password",
        username: "dana",
        password: PASSWORD,
        connecting: field(page.text, "connecting"),
      });
      expect(signedIn(joined), joined.text).toBe(true);
      expect((await call("GET", `/v1/idp/users/${ids.dana}`)).body.companySignIn).toMatchObject({
        linkedBy: "sign-in",
      });
      expect(signedIn(await new Browser().through(dana))).toBe(true);
    } finally {
      await roles(["dispatcher"]);
    }
  });

  it("lets the same person in from two windows at once, the first time", async () => {
    const windows = [new Browser(), new Browser(), new Browser()];
    const backs: string[] = [];
    for (const b of windows) backs.push(acme.signIn(await b.leave(), dana));
    const done = await Promise.all(windows.map((b, i) => b.send(backs[i] as string)));
    expect(done.map(signedIn)).toEqual([true, true, true]);
  });

  it("holds the provider to a fresh sign-in", async () => {
    const now = Math.floor(Date.now() / 1000);
    const enter = async (extra: Record<string, string>, person: Json) => {
      const b = new Browser();
      return b.send(acme.signIn(await b.leave(extra), person));
    };
    expect((await enter({ max_age: "300" }, dana)).res.status).toBe(502);
    expect((await enter({ max_age: "300" }, { ...dana, auth_time: now - 3600 })).res.status).toBe(502);
    expect((await enter({ prompt: "login" }, { ...dana, auth_time: now - 3600 })).res.status).toBe(502);
    expect(signedIn(await enter({ max_age: "300", prompt: "login" }, { ...dana, auth_time: now }))).toBe(
      true,
    );
  });

  it("says so on a page when the stored secret can't be read", async () => {
    await t.db.update(companySignIn).set({ clientSecretSealed: "v1.a.b.c" });
    const b = new Browser();
    const page = await b.open();
    const res = await b.press(page.text, { method: "company" });
    expect(res.res.status).toBe(502);
    expect(res.text).toContain('name="password"');
  });

  it("asks for a fresh sign-in there when the app wants one here", async () => {
    acme.signIn(await new Browser().leave({ prompt: "login", max_age: "60" }), dana);
    expect(acme.seen.get("prompt")).toBe("login");
    expect(acme.seen.get("max_age")).toBe("60");
    acme.signIn(await new Browser().leave(), dana);
    expect([acme.seen.get("prompt"), acme.seen.get("max_age")]).toEqual([null, null]);
  });

  it.each([
    ["an address nobody checked", { sub: "x1", email: "drew@acme.test" }],
    [
      "an address the provider says it didn't check",
      { sub: "x2", email: "drew@acme.test", email_verified: false },
    ],
    ["a check that is only a word", { sub: "x3", email: "drew@acme.test", email_verified: "true" }],
    ["an address no account has", { sub: "x4", email: "nobody@acme.test", email_verified: true }],
    [
      "a letter that only looks like the address's",
      { sub: "x6", email: "\u212Aim@acme.test", email_verified: true },
    ],
    ["an administrator's address", { sub: "x5", email: "olive@acme.test", email_verified: true }],
  ])("lets nobody in by %s", async (_what, person) => {
    const b = new Browser();
    const back = await b.through(person);
    expect(back.res.status).toBe(200);
    expect(back.text).toContain("Connect your account");
    expect(back.text).toContain(String(person.email));
    expect(await whoIs(b)).toBeNull();
    expect(await t.db.$count(companyIdentity)).toBe(0);
  });

  it("matches no address when told not to", async () => {
    await configure({ clientSecret: undefined, matchEmail: false });
    expect((await new Browser().through(dana)).text).toContain("Connect your account");
  });

  it("connects an administrator who signs in here once", async () => {
    const olive = { sub: "u-olive", email: "olive@acme.test", email_verified: true };
    const b = new Browser();
    const page = await b.through(olive);
    const connecting = field(page.text, "connecting");
    const form = { method: "password", username: "olive", connecting };
    const wrong = await b.press(page.text, { ...form, password: "not the password" });
    expect(wrong.res.status).toBe(401);
    expect(field(wrong.text, "connecting")).toBe(connecting);
    await t.db.execute(sql`delete from auth_failure`);
    const { result, rows } = await auditDuring(t, () => b.press(page.text, { ...form, password: PASSWORD }));
    expect(signedIn(result), result.text).toBe(true);
    expect(rows).toMatchObject([{ detail: { userId: ids.olive, linkedBy: "sign-in" } }]);
    const next = new Browser();
    expect(signedIn(await next.through(olive))).toBe(true);
    expect(await whoIs(next)).toBe("olive");
  });

  it("connects one person to one account", async () => {
    await new Browser().through(dana);
    const b = new Browser();
    const page = await b.through({ sub: "u-somebody" });
    const res = await b.press(page.text, {
      method: "password",
      username: "dana",
      password: PASSWORD,
      connecting: field(page.text, "connecting"),
    });
    expect(res.res.status).toBe(409);
    expect(res.text).toContain("already connected to somebody else");
    expect(await whoIs(b)).toBeNull();
  });

  it("connects nobody from another browser", async () => {
    const page = await new Browser().through({ sub: "u-attacker" });
    const victim = new Browser();
    const own = await victim.open();
    const res = await victim.press(own.text, {
      method: "password",
      username: "drew",
      password: PASSWORD,
      connecting: field(page.text, "connecting"),
    });
    expect(res.res.status).toBe(400);
    expect(await whoIs(victim)).toBeNull();
    expect(await t.db.$count(companyIdentity)).toBe(0);
  });

  it("takes an answer once, and only in the browser that asked", async () => {
    const b = new Browser();
    const back = acme.signIn(await b.leave(), dana);
    const thief = new Browser();
    await thief.open();
    expect((await thief.send(back)).res.status).toBe(400);
    expect(signedIn(await b.send(back))).toBe(true);
    expect((await b.send(back)).res.status).toBe(400);
    for (const bad of ["", "?state=x&code=y", "?state=a&state=b"]) {
      expect((await b.send(`${RETURN}${bad}`)).res.status).toBe(400);
    }
  });

  it("takes no answer that is ten minutes old, or for settings that changed since", async () => {
    const b = new Browser();
    const late = acme.signIn(await b.leave(), dana);
    setIdpSessionClock(() => new Date(Date.now() + 11 * 60_000));
    expect((await b.send(late)).res.status).toBe(400);
    setIdpSessionClock(undefined);
    const stale = acme.signIn(await b.leave(), dana);
    await configure({ clientId: "another" });
    expect((await b.send(stale)).res.status).toBe(400);
    expect(await whoIs(b)).toBeNull();
  });

  const forged: Array<[string, Partial<CompanyProvider>]> = [
    ["another issuer", { claims: { iss: "https://evil.test/" } }],
    ["another client", { claims: { aud: "another" } }],
    ["several clients, none of them named", { claims: { aud: ["ollie", "another"] } }],
    ["another sign-in's nonce", { claims: { nonce: "other" } }],
    ["a time gone by", { claims: { exp: 1_000 } }],
    ["no person", { claims: { sub: "" } }],
    ["no signature", { sign: (c) => new UnsecuredJWT(c).encode() }],
    [
      "a signature by the client secret",
      {
        sign: (c) =>
          new SignJWT(c)
            .setProtectedHeader({ alg: "HS256" })
            .sign(new TextEncoder().encode(SECRET.padEnd(32))),
      },
    ],
  ];
  it.each(forged)("refuses an ID token with %s", async (_what, spoiled) => {
    Object.assign(acme, spoiled);
    const b = new Browser();
    const back = await b.through(dana);
    expect(back.res.status).toBe(502);
    expect(back.text).toContain("Signing in with Acme did not work");
    // Still usable: the page again, with the way in by password.
    expect(field(back.text, "oauth_query")).not.toBe("");
    expect(await whoIs(b)).toBeNull();
    expect(await t.db.$count(companyIdentity)).toBe(0);
  });

  it("refuses an answer that names another issuer, or none where it should", async () => {
    for (const change of [
      (u: URL) => u.searchParams.set("iss", "https://evil.test/"),
      (u: URL) => u.searchParams.delete("iss"),
    ]) {
      const b = new Browser();
      const back = new URL(acme.signIn(await b.leave(), dana));
      change(back);
      expect((await b.send(back.href)).res.status).toBe(502);
    }
  });

  it("says so when the person gave up there, and never repeats what an answer says", async () => {
    const b = new Browser();
    const back = new URL(acme.signIn(await b.leave(), dana));
    back.searchParams.delete("code");
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("error_description", "<b>call the fake-help-desk</b>");
    const page = await b.send(back.href);
    expect(page.res.status).toBe(502);
    expect(page.text).not.toContain("fake-help-desk");
  });

  it("follows a changed key, and says when the provider is down", async () => {
    await new Browser().through(dana);
    await acme.rotate();
    vi.useFakeTimers({ now: Date.now() + 31_000, toFake: ["Date"] });
    try {
      expect(signedIn(await new Browser().through(dana))).toBe(true);
      const b = new Browser();
      const page = await b.open();
      vi.setSystemTime(Date.now() + 6 * 60_000);
      acme.down = true;
      const res = await b.press(page.text, { method: "company" });
      expect(res.res.status).toBe(502);
      expect(res.text).toContain('name="password"');
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the address separately when the ID token has none, and only about the same person", async () => {
    const { sub } = dana;
    acme.userinfo = { ...dana, sub: "someone-else" };
    expect((await new Browser().through({ sub })).text).toContain("Connect your account");
    acme.userinfo = dana;
    expect(signedIn(await new Browser().through({ sub }))).toBe(true);
  });

  it("lets no switched-off account in", async () => {
    await new Browser().through(dana);
    await call("POST", `/v1/idp/users/${ids.dana}/disable`, {});
    try {
      const b = new Browser();
      const back = await b.through(dana);
      expect(back.text).toContain("switched off");
      expect(await whoIs(b)).toBeNull();
    } finally {
      await call("POST", `/v1/idp/users/${ids.dana}/enable`);
    }
  });

  it("is not offered while off, nor taken", async () => {
    const b = new Browser();
    const page = await b.open();
    const back = acme.signIn(await b.leave(), dana);
    await configure({ clientSecret: undefined, enabled: false });
    expect((await b.open()).text).not.toContain("Sign in with Acme");
    expect((await b.press(page.text, { method: "company" })).res.status).toBe(400);
    expect((await b.send(back)).res.status).toBe(400);
  });

  it("disconnects a person, who is signed out", async () => {
    const b = new Browser();
    await b.through(dana);
    const { result, rows } = await auditDuring(t, () =>
      call("DELETE", `/v1/idp/users/${ids.dana}/company-sign-in`),
    );
    expect(result.status, result.text).toBe(200);
    expect(rows).toMatchObject([{ command: "user company sign-in disconnect", result: "ok" }]);
    expect((result.body.revoked as Json).sessions).toBeGreaterThan(0);
    expect(await whoIs(b)).toBeNull();
    expect((await call("GET", `/v1/idp/users/${ids.dana}`)).body.companySignIn).toBeNull();
    const mona = (await accessTokenFor(t, "mona")).headers;
    expect((await call("DELETE", `/v1/idp/users/${ids.olive}/company-sign-in`, undefined, mona)).status).toBe(
      403,
    );
  });

  it("disconnects no administrator while none has a way in of their own", async () => {
    const mine = and(eq(accountTable.userId, ids.olive as string), eq(accountTable.providerId, "credential"));
    const [kept] = await t.db.select().from(accountTable).where(mine);
    const path = `/v1/idp/users/${ids.olive}/company-sign-in`;
    await t.db.insert(companyIdentity).values({
      userId: ids.olive as string,
      issuer: ISSUER,
      subject: "u-olive",
      linkedBy: "sign-in",
      linkedAt: new Date(),
      lastSignInAt: new Date(),
    });
    await t.db.update(accountTable).set({ password: null }).where(mine);
    try {
      const refused = await call("DELETE", path);
      expect(refused.status, refused.text).toBe(409);
      expect(slugOf(refused)).toBe("administrator-needs-own-sign-in");
      expect(await t.db.$count(companyIdentity)).toBe(1);
    } finally {
      await t.db.update(accountTable).set({ password: kept?.password }).where(mine);
    }
    const other = (await accessTokenFor(t, "olive")).headers;
    expect((await call("DELETE", path, undefined, other)).status).toBe(200);
    // Signed out with it: a fresh token for what follows.
    owner = (await accessTokenFor(t, "olive")).headers;
  });
});

describe("required", () => {
  const require = (more: Json = {}) => configure({ clientSecret: undefined, required: true, ...more });

  it("needs somebody to have got in through it, for this client", async () => {
    const refused = async (more: Json = {}) =>
      slugOf(await call("PUT", PATH, settings({ required: true, ...more })));
    expect(await refused()).toBe("company-sign-in-unproven");
    await configure();
    expect(await refused()).toBe("company-sign-in-unproven");
    expect(await refused({ enabled: false })).toBe("company-sign-in-off");
    await new Browser().through(dana);
    await require();
    expect(await refused({ clientId: "another" })).toBe("company-sign-in-unproven");
  });

  it("holds everyone but administrators to it, and says so only to who proved themselves", async () => {
    await configure();
    await new Browser().through(dana);
    await require();
    const enter = async (username: string, password: string) => {
      await t.db.execute(sql`delete from auth_failure`);
      const b = new Browser();
      const page = await b.open();
      expect(page.text).toContain("Administrators: sign in here");
      return b.press(page.text, { method: "password", username, password });
    };
    const right = await enter("drew", PASSWORD);
    expect(right.res.status).toBe(403);
    expect(right.text).toContain("Your company signs in with Acme");
    const wrong = await enter("drew", "not the password");
    expect(wrong.res.status).toBe(401);
    expect(wrong.text).not.toContain("Your company signs in with");
    expect(signedIn(await enter("olive", PASSWORD))).toBe(true);
    // Who isn't known there yet connects with their password all the same.
    const b = new Browser();
    const page = await b.through({ sub: "u-drew" });
    const joined = await b.press(page.text, {
      method: "password",
      username: "drew",
      password: PASSWORD,
      connecting: field(page.text, "connecting"),
    });
    expect(signedIn(joined)).toBe(true);
  });

  it("ends sessions and apps recheckDays after the last sign-in there", async () => {
    await configure();
    const b = new Browser();
    const back = await b.through(dana);
    const { body } = await b.tokens(back.to);
    await require({ recheckDays: 3 });
    const kit = oauthKit(t);
    const first = await kit.refresh(String(body.refresh_token), clientId);
    expect(first.res.status).toBe(200);
    expect(signedIn({ ...(await b.open()), res: new Response() })).toBe(true);

    setIdpSessionClock(() => new Date(Date.now() + 3 * DAY + 1000));
    expect((await kit.refresh(String(first.body.refresh_token), clientId)).res.status).toBe(400);
    expect((await b.open()).text).toContain("Sign in with Acme");
    // Back at the provider, back in.
    expect(signedIn(await b.through(dana))).toBe(true);
    setIdpSessionClock(undefined);
  });

  it("doesn't bring back who left when it is loosened", async () => {
    const kit = oauthKit(t);
    for (const loosen of [
      () => call("PUT", PATH, settings({ clientSecret: undefined })),
      () => call("PUT", PATH, settings({ clientSecret: undefined, required: true, recheckDays: 30 })),
      () => call("DELETE", PATH),
      () => cli(t, ["idp", "company-sign-in", "off"]),
    ]) {
      await configure();
      const b = new Browser();
      const { body } = await b.tokens((await b.through(dana)).to);
      await require({ recheckDays: 3 });
      await t.db
        .update(companyIdentity)
        .set({ lastSignInAt: new Date(Date.now() - 4 * DAY) })
        .where(eq(companyIdentity.userId, ids.dana as string));
      expect((await call("GET", `/v1/idp/users/${ids.dana}`)).body).toMatchObject({
        sessions: 0,
        signIns: 0,
      });
      // Nor is anything pushed or posted to them meanwhile.
      const [who] = await t.db
        .select()
        .from(principal)
        .where(eq(principal.subject, ids.dana as string));
      const entitled = () => t.db.transaction(async (tx) => t.builtin?.entitlement(tx, who?.id ?? ""));
      expect(await entitled()).toBeNull();
      await loosen();
      expect((await kit.refresh(String(body.refresh_token), clientId)).res.status).toBe(400);
      expect((await b.open()).text).not.toBe("");
      await t.db.delete(companyIdentity);
      await t.db.delete(companySignIn);
      expect(await entitled()).not.toBeNull();
    }
  });

  it("lets somebody whose time ran out sign out", async () => {
    await configure();
    const b = new Browser();
    const { body } = await b.tokens((await b.through(dana)).to);
    await require({ recheckDays: 1 });
    await t.db.update(companyIdentity).set({ lastSignInAt: new Date(Date.now() - 2 * DAY) });
    const out = await b.send(
      `/idp/oauth2/end-session?${new URLSearchParams({ id_token_hint: String(body.id_token) })}`,
    );
    expect(out.res.status, out.text).toBeLessThan(400);
    expect(await whoIs(b)).toBeNull();
  });

  it("counts no switched-off administrator as the way back in", async () => {
    await configure();
    await new Browser().through(dana);
    const deputy = (await accessTokenFor(t, "olive")).headers;
    await t.db
      .update(principal)
      .set({ status: "disabled" })
      .where(eq(principal.subject, ids.olive as string));
    const draft = { target: null, detail: {} };
    const input = {
      ...settings(),
      clientSecret: undefined,
      required: true,
      matchEmail: true,
      recheckDays: 7,
    };
    try {
      await expect(
        t.db.transaction((tx) =>
          putCompanySignIn(
            tx,
            { key: null, tenantId: DEFAULT_TENANT_ID, localSignIn: true },
            input as Parameters<typeof putCompanySignIn>[2],
            draft,
          ),
        ),
      ).rejects.toThrow(/no administrator/);
    } finally {
      await t.db
        .update(principal)
        .set({ status: "active" })
        .where(eq(principal.subject, ids.olive as string));
    }
    expect((await call("GET", PATH, undefined, deputy)).status).toBe(200);
  });

  it("leaves an administrator's sign-ins alone", async () => {
    await configure();
    await new Browser().through(dana);
    await require({ recheckDays: 1 });
    const kit = oauthKit(t);
    const cookie = kit.idpCookie(await kit.issueSession(ids.olive as string));
    expect((await kit.codeFlow({ cookie, clientId, scope: "olliefms:me:read" })).access_token).toBeTruthy();
    const drew = kit.idpCookie(await kit.issueSession(ids.drew as string));
    await expect(kit.codeFlow({ cookie: drew, clientId, scope: "olliefms:me:read" })).rejects.toThrow(
      "no code",
    );
  });

  it("can be turned off on the host, keeping who is who", async () => {
    await configure();
    await new Browser().through(dana);
    await require();
    const shown = await cli(t, ["idp", "company-sign-in", "show", "--json"]);
    expect(shown.stdout).toContain(ISSUER);
    expect(shown.stdout).not.toContain(SECRET);
    expect((await cli(t, ["idp", "company-sign-in", "off"])).code).toBe(0);
    expect((await call("GET", PATH)).body).toMatchObject({
      settings: { enabled: false, required: false },
      connected: 1,
    });
  });
});

describe("the person's apps", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgo=";
  const board = { name: "Board", url: "https://board.acme.test/", icon: PNG };
  const fuel = { name: "Fuel cards", url: "https://fuel.acme.test/a?b=1#c", icon: null };
  const sent = [
    { ...board, current: true },
    { name: fuel.name, url: fuel.url },
  ];
  const appsWith = async (token: unknown) => {
    const res = await call("GET", "/v1/me/apps", undefined, { authorization: `Bearer ${token}` });
    expect(res.status, res.text).toBe(200);
    return res.body.apps;
  };
  const enter = async (person: Json = dana) => {
    const b = new Browser();
    const back = await b.through(person);
    expect(signedIn(back), back.text).toBe(true);
    const { body } = await b.tokens(back.to);
    return { b, body, apps: () => appsWith(body.access_token) };
  };
  const refresh = async (body: Json) =>
    (
      await oauthKit(t).tokenRequest({
        grant_type: "refresh_token",
        refresh_token: String(body.refresh_token),
        client_id: clientId,
        resource: RESOURCE,
      })
    ).body;

  beforeEach(async () => {
    await t.db.delete(companySessionApps);
    await configure({ appsScope: "apps" });
    acme.userinfo = { sub: dana.sub, apps: sent };
  });

  it("are asked for with one more scope, and kept for that sign-in alone", async () => {
    const first = await enter();
    expect(acme.seen.get("scope")).toBe("openid email profile apps");
    expect(await first.apps()).toEqual([board, fuel]);
    // A refreshed token is from the same sign-in.
    expect(await appsWith((await refresh(first.body)).access_token)).toEqual([board, fuel]);

    // Another sign-in has the list sent with it, and none by password.
    acme.userinfo = { sub: dana.sub, apps: [] };
    const second = await enter();
    expect(await second.apps()).toEqual([]);
    expect(await first.apps()).toEqual([board, fuel]);
    expect(await appsWith((await accessTokenFor(t, "dana")).token)).toBeNull();
  });

  it("are read from the ID token when they are there, and only when asked for", async () => {
    acme.claims = { apps: [{ name: "In the token", url: "https://a.test" }] };
    expect(await (await enter()).apps()).toEqual([
      { name: "In the token", url: "https://a.test/", icon: null },
    ]);
    await configure({ appsScope: null });
    acme.asked = [];
    expect(await (await enter()).apps()).toBeNull();
    expect(acme.seen.get("scope")).toBe("openid email profile");
    expect(acme.asked.some((url) => url.endsWith("/me"))).toBe(false);
  });

  it("never fail a sign-in, and are nobody else's", async () => {
    for (const userinfo of [null, { sub: "u-other", apps: sent }, { sub: dana.sub, apps: "x" }]) {
      acme.userinfo = userinfo;
      expect(await (await enter()).apps()).toBeNull();
      expect(console.warn).toHaveBeenLastCalledWith(expect.stringContaining("no apps claim that is a list"));
    }
    acme.userinfo = { sub: dana.sub, apps: [{ name: "Private", url: "http://a.test" }] };
    expect(await (await enter()).apps()).toEqual([]);
    expect(console.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("asked for apps: 1 sent, none usable"),
    );
  });

  it("are read from userinfo when the ID token's claim is no list", async () => {
    acme.claims = { apps: null };
    expect(await (await enter()).apps()).toHaveLength(2);
  });

  it("don't let the ID token vouch for the address in userinfo", async () => {
    acme.userinfo = { sub: "u-y", email: "drew@acme.test", email_verified: false };
    const page = await new Browser().through({ sub: "u-y", email_verified: true });
    expect(page.text).toContain("Connect your account");
  });

  it("don't let userinfo vouch for the address in the ID token", async () => {
    acme.userinfo = { sub: "u-x", email: "x@else.test", email_verified: true, apps: sent };
    const page = await new Browser().through({ sub: "u-x", email: "drew@acme.test" });
    expect(page.text).toContain("Connect your account");
  });

  it("come with the sign-in that connects the two", async () => {
    acme.userinfo = { sub: "u-olive", apps: sent };
    const b = new Browser();
    const page = await b.through({ sub: "u-olive" });
    const joined = await b.press(page.text, {
      method: "password",
      username: "olive",
      password: PASSWORD,
      connecting: field(page.text, "connecting"),
    });
    expect(signedIn(joined), joined.text).toBe(true);
    expect(await appsWith((await b.tokens(joined.to)).body.access_token)).toEqual([board, fuel]);
  });

  it("go when the person signs out, and a token that lasts longer finds none", async () => {
    const { b, body, apps } = await enter();
    await b.send(`/idp/oauth2/end-session?${new URLSearchParams({ id_token_hint: String(body.id_token) })}`);
    expect(await whoIs(b)).toBeNull();
    expect(await apps()).toBeNull();
    expect(await t.db.$count(companySessionApps)).toBe(0);
  });

  it("go when the company stops asking, or changes or removes its server", async () => {
    const ways = [
      () => configure({ appsScope: null }),
      () => configure({ appsScope: "apps", clientId: "another" }),
      () => call("DELETE", PATH),
    ];
    for (const way of ways) {
      await configure({ appsScope: "apps" });
      const { apps } = await enter();
      expect(await apps()).not.toBeNull();
      await way();
      expect(await t.db.$count(companySessionApps)).toBe(0);
      expect(await apps()).toBeNull();
    }
    // Turned off, they are not given out meanwhile.
    await configure({ appsScope: "apps" });
    const { apps } = await enter();
    await configure({ enabled: false });
    expect(await apps()).toBeNull();
    await configure();
    expect(await apps()).toHaveLength(2);
  });

  it("are not another provider's, though an older version changed or removed it", async () => {
    const { apps } = await enter();
    const [row] = await t.db.select().from(companySignIn);
    // What a server that doesn't know the lists leaves behind.
    await t.db.update(companySignIn).set({ configId: randomUUID(), clientId: "another" });
    expect(await apps()).toBeNull();
    await t.db.update(companySignIn).set({ configId: row?.configId, clientId: "ollie" });
    expect(await apps()).toHaveLength(2);
    await t.db.delete(companySignIn);
    await configure({ appsScope: "apps" });
    expect(await apps()).toBeNull();
    expect(await t.db.$count(companySessionApps)).toBe(0);
  });

  it("are dropped from an unfinished sign-in too, and not kept with one that was under way", async () => {
    acme.userinfo = { sub: "u-olive", apps: sent };
    const b = new Browser();
    const page = await b.through({ sub: "u-olive" });
    await configure({ appsScope: null });
    await configure({ appsScope: "apps" });
    const joined = await b.press(page.text, {
      method: "password",
      username: "olive",
      password: PASSWORD,
      connecting: field(page.text, "connecting"),
    });
    expect(await appsWith((await b.tokens(joined.to)).body.access_token)).toBeNull();

    const [row] = await t.db.select().from(companySignIn);
    const [session] = await t.db.select().from(sessionTable).limit(1);
    const list = { configId: String(row?.configId), apps: [board] };
    await keepApps(t.db, randomUUID(), list);
    await keepApps(t.db, String(session?.id), { ...list, configId: randomUUID() });
    await t.db.update(companySignIn).set({ appsScope: null });
    await keepApps(t.db, String(session?.id), list);
    expect(await t.db.$count(companySessionApps)).toBe(0);
  });

  it("go when an administrator disconnects the person", async () => {
    const { apps } = await enter();
    expect((await call("DELETE", `/v1/idp/users/${ids.dana}/company-sign-in`)).status).toBeLessThan(300);
    expect(await apps()).toBeNull();
    expect(await t.db.$count(companySessionApps)).toBe(0);
  });

  it("keep the setting when a change doesn't mention it, and take one scope only", async () => {
    expect((await configure({ name: "Acme two" })).appsScope).toBe("apps");
    expect((await configure({ clientId: "another" })).appsScope).toBeNull();
    for (const appsScope of ["", "two scopes", 'a"b', "a".repeat(101)]) {
      expect((await call("PUT", PATH, settings({ appsScope }))).status, appsScope).toBe(400);
    }
  });

  it("are done without when the provider refuses the scope, once", async () => {
    const b = new Browser();
    const refuse = (address: string) => {
      const asked = new URL(address).searchParams;
      return `${asked.get("redirect_uri")}?${new URLSearchParams({
        error: "invalid_scope",
        state: asked.get("state") ?? "",
        iss: ISSUER,
      })}`;
    };
    const again = await b.send(refuse(await b.leave()));
    expect(again.res.status).toBe(200);
    expect(new URL(again.to).searchParams.get("scope")).toBe("openid email profile");
    const back = await b.send(acme.signIn(again.to, dana));
    expect(signedIn(back), back.text).toBe(true);
    expect(await appsWith((await b.tokens(back.to)).body.access_token)).toBeNull();

    const other = new Browser();
    const second = await other.send(refuse(await other.leave()));
    const third = await other.send(refuse(second.to));
    expect(third.res.status).toBe(502);
  });

  it("are deleted once the sign-in has run out, though nobody comes back", async () => {
    const old = await enter();
    const live = await enter();
    const token = decodeURIComponent(old.b.jar.get("olliefms-idp.session_token") ?? "").split(".")[0] ?? "";
    await t.db
      .update(sessionTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(sessionTable.token, token));
    expect(await old.apps()).toBeNull();
    await t.db.delete(companySignInAttempt);
    const left = new Browser();
    await left.through({ sub: "u-stranger" });
    await new Browser().leave();
    await t.db
      .update(companySignInAttempt)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(companySignInAttempt.stage, "unknown"));
    await asSystem(() => appsPruneHandler(t.db).run({}, {} as never));
    expect(await t.db.$count(companySessionApps)).toBe(1);
    expect(await t.db.$count(companySignInAttempt)).toBe(1);
    expect(await live.apps()).toHaveLength(2);
  });

  it("are taken entry by entry, leaving out what can't be used", () => {
    const url = "https://a.test/";
    const only = (entry: Json) => appsFrom([{ name: "A", url, ...entry }]);
    expect(only({ name: "  A  ", url: "https://A.test" })).toEqual([{ name: "A", url, icon: null }]);
    expect(only({ name: "\u{1F69A}".repeat(40) })).toHaveLength(1);
    for (const name of [undefined, 7, " ", "a".repeat(41), "a\u202Eb", "a\u0000", "a\ud800"]) {
      expect(only({ name }), String(name)).toEqual([]);
    }
    for (const bad of [
      undefined,
      "/a",
      "http://a.test/",
      "javascript:alert(1)",
      "https://me@a.test/",
      "https://me:pw@a.test/",
      `https://a.test/${"a".repeat(2000)}`,
      // Longer once written out in full.
      `https://a.test/${"\u00e9".repeat(1000)}`,
    ]) {
      expect(only({ url: bad }), String(bad)).toEqual([]);
    }
    for (const icon of [
      "https://a.test/i.png",
      "data:image/svg+xml;base64,PHN2Zz4=",
      "data:image/png;base64,",
      'data:image/png;base64,AAAA"',
      `data:image/png;base64,${"A".repeat(6000)}`,
    ]) {
      expect(only({ icon })).toEqual([{ name: "A", url, icon: null }]);
    }
    expect(appsFrom([null, 1, [], {}, { name: "A", url }, { name: "B", url: "https://A.test" }])).toEqual([
      { name: "A", url, icon: null },
    ]);
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `${i}`, url: `https://a.test/${i}` }));
    expect(appsFrom(many)?.map((a) => a.name)).toEqual(many.slice(0, 30).map((a) => a.name));
    for (const none of [undefined, null, {}, "x"]) expect(appsFrom(none)).toBeNull();
  });
});

describe("what it is built on", () => {
  it("takes Google's word for its own addresses and a Workspace's only", async () => {
    const id = { issuer: "https://accounts.google.com", clientId: "g", clientSecret: null };
    const google = await companyProvider(id);
    const providers = new Providers(google.fetch);
    const addressOf = async (person: Json) => {
      const provider = await providers.of(id.issuer);
      const [state, nonce, codeVerifier] = [newVerifier(), newVerifier(), newVerifier()];
      const redirectUri = RETURN;
      const input = {
        clientId: "g",
        redirectUri,
        state,
        nonce,
        codeVerifier,
        prompt: null,
        maxAge: null,
        appsScope: null,
      };
      const back = google.signIn(authorizationUrl(provider, input), {
        sub: "1",
        email_verified: true,
        ...person,
      });
      const code = queryOf(back).get("code") ?? "";
      return (await providers.personOf(id, { code, codeVerifier, redirectUri, nonce, appsAsked: false }))
        .verifiedEmail;
    };
    expect(await addressOf({ email: "Dana@acme.test" })).toBeNull();
    expect(await addressOf({ email: "Dana@acme.test", hd: "acme.test" })).toBe("dana@acme.test");
    expect(await addressOf({ email: "dana@gmail.com" })).toBe("dana@gmail.com");
  });

  it("reaches no private address, and no plain http", async () => {
    const get = providerFetch(() => []);
    for (const url of [
      "https://127.0.0.1/x",
      "https://10.0.0.8/x",
      "https://169.254.169.254/x",
      "http://example.com/",
    ]) {
      await expect(get(url), url).rejects.toBeInstanceOf(DocumentFetchError);
    }
  });

  it("works with a certified provider", async () => {
    const issuer = "https://real.acme.test";
    const provider = new Provider(issuer, {
      clients: [
        {
          client_id: "ollie",
          client_secret: SECRET,
          redirect_uris: [RETURN],
          application_type: "native",
          token_endpoint_auth_method: "client_secret_basic",
        },
      ],
      cookies: { keys: ["k"] },
      claims: { email: ["email", "email_verified"], profile: ["name"] },
      findAccount: async (_ctx, sub) => ({
        accountId: sub,
        claims: async () => ({ sub, email: `${sub}@acme.test`, email_verified: true }),
      }),
      features: { devInteractions: { enabled: true } },
    });
    provider.proxy = true;
    const server = createServer(provider.callback());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const forwarded = { "x-forwarded-proto": "https", "x-forwarded-host": "real.acme.test" };
    const jar = new Map<string, string>();
    const ask = async (url: string, form?: URLSearchParams, headers: Record<string, string> = {}) => {
      const { pathname, search } = new URL(url, issuer);
      const res = await fetch(`${at}${pathname}${search}`, {
        redirect: "manual",
        method: form ? "POST" : "GET",
        headers: { ...forwarded, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...headers },
        ...(form ? { body: form } : {}),
      });
      for (const line of res.headers.getSetCookie()) {
        const [pair = ""] = line.split(";");
        jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
      }
      return res;
    };
    elsewhere = async (url, request) => {
      const res = await ask(url, request?.form, request?.headers);
      return { status: res.status, contentType: "", cacheControl: "", body: await res.text() };
    };
    try {
      await configure({ issuer });
      const b = new Browser();
      let next = await b.leave();
      for (let hop = 0; hop < 12 && !next.startsWith(RETURN); hop++) {
        let res = await ask(next);
        const prompt = /name="prompt" value="(login|consent)"/.exec(await res.text())?.[1];
        if (prompt) res = await ask(next, new URLSearchParams({ prompt, login: "dana", password: "x" }));
        next = new URL(res.headers.get("location") ?? "/stuck", issuer).href;
      }
      const back = await b.send(next);
      expect(signedIn(back), back.text).toBe(true);
      expect(await whoIs(b)).toBe("dana");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("leaves no usable trace of a sign-in in the database", async () => {
    await configure();
    const b = new Browser();
    const to = new URL(await b.leave());
    const rows = JSON.stringify(await t.db.select().from(companySignInAttempt));
    expect(rows).not.toContain(to.searchParams.get("state"));
    expect(rows).not.toContain(b.jar.get("olliefms-idp.csrf"));
  });
});
