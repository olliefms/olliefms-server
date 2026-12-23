import { createHash, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { RateLimiter } from "../../src/core/http/limiter.js";
import { oauthClient, oauthClientResource, oauthConsent } from "../../src/db/schema/idp.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { setBrandText } from "../../src/email/brand.js";
import { DCR_GLOBAL_PER_HOUR, DCR_LIVE_MAX, narrowDynamicClients } from "../../src/idp/dcr.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { cli, cliEnv, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";

// Dynamic client registration (RFC 7591), IDP_DCR=on: anonymous, public
// clients only, scopes within IDP_DCR_SCOPES, bounded by a per-network bucket,
// an hourly and a live cap in the database, and pruning. The consent page
// marks such a client.

const ORIGIN = "http://localhost:3000";
const RESOURCE = ORIGIN;
const REDIRECT = "https://notes.example.com/callback";
const DCR_ENV = { IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read stops:read" };

let t: TestApp;
let limiter: RateLimiter;
let net = 0;
// A fresh client network per call, so the per-network bucket stays out of the way.
const fresh = () => from(`198.51.${(net++ % 250) + 1}.9`);

async function register(body: unknown, init: { headers?: Record<string, string>; env?: unknown } = {}) {
  const res = await t.app.request(
    "/idp/oauth2/register",
    {
      method: "POST",
      headers: { "content-type": "application/json", ...init.headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    init.env ?? fresh(),
  );
  const text = await res.text();
  return { res, status: res.status, body: (text ? JSON.parse(text) : null) as Record<string, unknown> };
}

const row = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];

const dynamicCount = async () =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.kind, "dynamic"))).length;

// Dynamic rows written as registration writes them, created when given.
async function seedDynamic(count: number, values: { createdAt?: string; lastUsedAt?: string | null } = {}) {
  await t.db.execute(sql`
    insert into oauth_client (id, client_id, kind, token_endpoint_auth_method, skip_consent, redirect_uris,
      grant_types, response_types, scopes, created_at, updated_at, last_used_at)
    select gen_random_uuid(), 'seed-' || md5(random()::text), 'dynamic', 'none', false,
      array[${REDIRECT}], array['authorization_code','refresh_token'], array['code'], array['openid'],
      ${values.createdAt ? sql`now() - ${values.createdAt}::interval` : sql`now()`},
      now(),
      ${values.lastUsedAt ? sql`now() - ${values.lastUsedAt}::interval` : sql`null`}
    from generate_series(1, ${count})`);
}

const clearDynamic = () => t.db.delete(oauthClient).where(eq(oauthClient.kind, "dynamic"));

beforeAll(async () => {
  limiter = new RateLimiter();
  t = await testApp(DCR_ENV, { limiter });
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("with IDP_DCR off", () => {
  it("answers 404 and advertises no registration endpoint", async () => {
    const off = await testApp();
    try {
      const res = await off.app.request("/idp/oauth2/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [REDIRECT] }),
      });
      expect(res.status).toBe(404);
      const doc = (await (await off.app.request("/idp/.well-known/openid-configuration")).json()) as Record<
        string,
        unknown
      >;
      expect(doc.registration_endpoint).toBeUndefined();
    } finally {
      await off.stop();
    }
  });
});

describe("POST /idp/oauth2/register", () => {
  it("is advertised in discovery", async () => {
    for (const path of [
      "/idp/.well-known/openid-configuration",
      "/.well-known/oauth-authorization-server/idp",
    ]) {
      const doc = (await (await t.app.request(path)).json()) as Record<string, unknown>;
      expect(doc.registration_endpoint).toBe(`${ORIGIN}/idp/oauth2/register`);
    }
  });

  it("registers a public client and answers only the allow-listed fields, no-store", async () => {
    const res = await register({
      redirect_uris: [REDIRECT],
      client_name: "Notes",
      scope: "openid olliefms:trips:read olliefms:system:admin",
      jwks_uri: "https://evil.example.com/jwks",
      backchannel_logout_uri: "https://evil.example.com/bc",
      skip_consent: true,
      logo_uri: "https://evil.example.com/logo.png",
      software_statement: "x",
    });
    expect(res.status).toBe(201);
    expect(res.res.headers.get("cache-control")).toBe("no-store");
    const clientId = res.body.client_id as string;
    expect(res.body).toEqual({
      client_id: clientId,
      client_id_issued_at: expect.any(Number),
      client_name: "Notes",
      redirect_uris: [REDIRECT],
      post_logout_redirect_uris: [],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      application_type: "web",
      scope: "openid profile email offline_access olliefms:trips:read",
    });
    const stored = await row(clientId);
    expect(stored).toMatchObject({
      kind: "dynamic",
      tokenEndpointAuthMethod: "none",
      clientSecret: null,
      skipConsent: false,
      requirePKCE: true,
      enableEndSession: true,
      clientCredentialsScopes: [],
      jwksUri: null,
      backchannelLogoutUri: null,
      icon: null,
      softwareStatement: null,
      userId: null,
    });
    expect(
      await t.db.select().from(oauthClientResource).where(eq(oauthClientResource.clientId, clientId)),
    ).toMatchObject([{ resourceId: RESOURCE }]);
    // No audit row: unauthenticated writes would flood the table.
    expect(await t.db.select().from(adminAudit).where(eq(adminAudit.target, clientId))).toEqual([]);
  });

  it("refuses what a self-registered client may not be", async () => {
    const before = await dynamicCount();
    const cases: Array<[unknown, string]> = [
      [
        { redirect_uris: [REDIRECT], token_endpoint_auth_method: "client_secret_basic" },
        "invalid_client_metadata",
      ],
      [{ redirect_uris: [REDIRECT], grant_types: ["client_credentials"] }, "invalid_client_metadata"],
      [{ redirect_uris: [REDIRECT], response_types: ["token"] }, "invalid_client_metadata"],
      [{ redirect_uris: ["myapp://cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: ["http://notes.example.com/cb"] }, "invalid_redirect_uri"],
      [{ redirect_uris: [REDIRECT], scope: "openid olliefms:users:write" }, "invalid_client_metadata"],
    ];
    for (const [body, error] of cases) {
      const res = await register(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error).toBe(error);
      expect(res.res.headers.get("cache-control")).toBe("no-store");
    }
    expect(await dynamicCount()).toBe(before);
  });

  it("refuses a name that impersonates this server or an admin's client", async () => {
    await cli(
      t,
      ["idp", "client", "add", "--name", "Fleet Web", "--redirect-uri", "https://f.example.com/cb"],
      {
        env: DCR_ENV,
      },
    );
    for (const name of ["olliefms", "OLLIEFMS", "fleet web", " Fleet Web "]) {
      const res = await register({ redirect_uris: [REDIRECT], client_name: name });
      expect(res.status, name).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
    }
    // Another dynamic client's name is not protected.
    expect((await register({ redirect_uris: [REDIRECT], client_name: "Notes" })).status).toBe(201);
  });

  it("refuses the company's own name once its pages show it", async () => {
    await setBrandText(t.db, { displayName: "Oak Freight" });
    try {
      const res = await register({ redirect_uris: [REDIRECT], client_name: "0ak Frelght" });
      expect(res.status).toBe(400);
    } finally {
      await setBrandText(t.db, { displayName: null });
    }
  });

  it("ignores a cookie and an Authorization header", async () => {
    const userId = (await createUser(t, { username: "cora", password: SECRETS.first, roles: ["dispatcher"] }))
      .id;
    const kit = oauthKit(t);
    const cookie = kit.idpCookie(await kit.issueSession(userId));
    const res = await register(
      { redirect_uris: [REDIRECT] },
      { headers: { cookie, authorization: "Bearer not-an-initial-access-token" } },
    );
    expect(res.status).toBe(201);
    expect((await row(res.body.client_id as string))?.userId).toBeNull();
  });

  it("refuses a body over 16 KiB, another media type and something that is not JSON", async () => {
    const big = await register({ redirect_uris: [REDIRECT], client_name: "x", pad: "a".repeat(17 * 1024) });
    expect(big.status).toBe(400);
    expect(big.body.error).toBe("invalid_client_metadata");
    const form = await t.app.request(
      "/idp/oauth2/register",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `redirect_uris=${encodeURIComponent(REDIRECT)}`,
      },
      fresh(),
    );
    expect(form.status).toBe(400);
    expect(((await form.json()) as { error: string }).error).toBe("invalid_client_metadata");
    expect((await register("{not json")).status).toBe(400);
  });
});

describe("limits", () => {
  it("gives the third request in a burst from one network 429 with Retry-After", async () => {
    const network = from("203.0.113.40");
    expect((await register({ redirect_uris: [REDIRECT] }, { env: network })).status).toBe(201);
    expect((await register({ redirect_uris: [REDIRECT] }, { env: from("203.0.113.41") })).status).toBe(201);
    const third = await register({ redirect_uris: [REDIRECT] }, { env: network });
    expect(third.status).toBe(429);
    expect(third.body).toEqual({ error: "temporarily_unavailable" });
    expect(Number(third.res.headers.get("retry-after"))).toBeGreaterThan(0);
    // Callers with no usable network share one bucket.
    const shared = await Promise.all(
      [1, 2, 3].map(() => register({ redirect_uris: [REDIRECT] }, { env: {} })),
    );
    expect(shared.map((r) => r.status).sort()).toEqual([201, 201, 429]);
  });

  it("caps registrations at 30 an hour across every network (429, Retry-After 3600)", async () => {
    await clearDynamic();
    await seedDynamic(DCR_GLOBAL_PER_HOUR - 1, { createdAt: "10 minutes" });
    // Older ones do not count.
    await seedDynamic(5, { createdAt: "2 hours", lastUsedAt: "1 hour" });
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    const over = await register({ redirect_uris: [REDIRECT] });
    expect(over.status).toBe(429);
    expect(over.res.headers.get("retry-after")).toBe("3600");
    expect(over.body.error).toBe("temporarily_unavailable");
  });

  it("never exceeds the hourly cap under concurrent registrations", async () => {
    await clearDynamic();
    await seedDynamic(DCR_GLOBAL_PER_HOUR - 3, { createdAt: "10 minutes" });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => register({ redirect_uris: [REDIRECT] })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(3);
    expect(results.filter((r) => r.status === 429)).toHaveLength(5);
    expect(await dynamicCount()).toBe(DCR_GLOBAL_PER_HOUR);
  });

  it("refuses at 1000 live dynamic clients (503), and an admin removing some makes room", async () => {
    await clearDynamic();
    await seedDynamic(DCR_LIVE_MAX, { createdAt: "3 hours", lastUsedAt: "1 hour" });
    const full = await register({ redirect_uris: [REDIRECT] });
    expect(full.status).toBe(503);
    expect(full.body.error).toBe("temporarily_unavailable");
    await t.db.execute(
      sql`delete from oauth_client where id in (select id from oauth_client where kind = 'dynamic' limit 1)`,
    );
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
  });

  it("never exceeds the live cap under concurrent registrations", async () => {
    await clearDynamic();
    await seedDynamic(DCR_LIVE_MAX - 2, { createdAt: "3 hours", lastUsedAt: "1 hour" });
    const results = await Promise.all(
      Array.from({ length: 6 }, () => register({ redirect_uris: [REDIRECT] })),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(2);
    expect(results.filter((r) => r.status === 503)).toHaveLength(4);
    expect(await dynamicCount()).toBe(DCR_LIVE_MAX);
  });

  it("prunes unused clients after 7 days and idle ones after 90 days, 50 at a time, and no others", async () => {
    await clearDynamic();
    await seedDynamic(40, { createdAt: "8 days" }); // never used, over 7 days old: pruned
    await seedDynamic(30, { createdAt: "200 days", lastUsedAt: "91 days" }); // idle: pruned
    await seedDynamic(7, { createdAt: "6 days" }); // never used, under 7 days: kept
    await seedDynamic(9, { createdAt: "200 days", lastUsedAt: "89 days" }); // used: kept
    await cli(
      t,
      ["idp", "client", "add", "--name", "Old web", "--redirect-uri", "https://o.example.com/cb"],
      {
        env: DCR_ENV,
      },
    );
    await t.db
      .update(oauthClient)
      .set({ createdAt: sql`now() - interval '400 days'` })
      .where(eq(oauthClient.kind, "interactive"));
    const interactive = (await t.db.select().from(oauthClient).where(eq(oauthClient.kind, "interactive")))
      .length;
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect(await dynamicCount()).toBe(40 + 30 + 7 + 9 - 50 + 1);
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect(await dynamicCount()).toBe(7 + 9 + 2);
    expect((await t.db.select().from(oauthClient).where(eq(oauthClient.kind, "interactive"))).length).toBe(
      interactive,
    );
  });
});

describe("a dynamic client end to end", () => {
  it("runs code with PKCE through a marked consent page, within entitlement and IDP_DCR_SCOPES, and consent is remembered", async () => {
    await clearDynamic();
    const made = await register({
      redirect_uris: [REDIRECT],
      client_name: "Notes <b>app</b>",
      scope: "openid olliefms:trips:read olliefms:stops:read",
    });
    expect(made.status).toBe(201);
    const clientId = made.body.client_id as string;
    // A dispatcher also holds trips:write, which the client may not ask for:
    // the grant is the entitlement within what the client registered.
    const userId = (await createUser(t, { username: "dina", password: SECRETS.first, roles: ["dispatcher"] }))
      .id;
    const kit = oauthKit(t);
    const cookie = kit.idpCookie(await kit.issueSession(userId));
    const authorize = async (challenge: string) => {
      const params = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        scope: "openid olliefms:trips:read olliefms:stops:read olliefms:trips:write",
        state: "s",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: RESOURCE,
      });
      return t.app.request(`/idp/oauth2/authorize?${params}`, { headers: { cookie, accept: "text/html" } });
    };
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const first = await authorize(challenge);
    const consentAt = first.headers.get("location") ?? "";
    expect(consentAt.startsWith("/idp/consent?"), consentAt).toBe(true);
    const page = await t.app.request(`${ORIGIN}${consentAt}`, { headers: { cookie, accept: "text/html" } });
    const text = await page.text();
    expect(text).toContain("registered itself with this server; its name is not verified");
    expect(text).toContain(clientId);
    expect(text).toContain("notes.example.com");
    expect(text).toContain("Notes &lt;b&gt;app&lt;/b&gt;");
    expect(text).not.toContain("olliefms:trips:write</code>");
    const value = (name: string) =>
      (new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1] ?? "").replace(/&amp;/g, "&");
    const yes = await t.app.request(`${ORIGIN}/idp/consent`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        oauth_query: value("oauth_query"),
        csrf: value("csrf"),
        scope: value("scope"),
        decision: "accept",
      }).toString(),
    });
    const code = new URL(yes.headers.get("location") ?? "", ORIGIN).searchParams.get("code") ?? "";
    expect(code).not.toBe("");
    const tokens = await kit.tokenRequest({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
      resource: RESOURCE,
    });
    expect(tokens.res.status).toBe(200);
    expect(decodeJwt(tokens.body.access_token as string).scp).toEqual([
      "openid",
      "olliefms:trips:read",
      "olliefms:stops:read",
    ]);
    expect((await row(clientId))?.lastUsedAt).toBeInstanceOf(Date);
    // Remembered: the same scopes again skip the page.
    const again = await authorize(createHash("sha256").update("x").digest("base64url"));
    expect(new URL(again.headers.get("location") ?? "", ORIGIN).searchParams.get("code")).not.toBeNull();
    expect(
      await t.db
        .select()
        .from(oauthConsent)
        .where(and(eq(oauthConsent.clientId, clientId), eq(oauthConsent.userId, userId))),
    ).toHaveLength(1);
  });
});

describe("narrowing at boot", () => {
  it("takes a scope removed from IDP_DCR_SCOPES away from every dynamic client, with one audit row", async () => {
    await clearDynamic();
    const made = await register({ redirect_uris: [REDIRECT] });
    const clientId = made.body.client_id as string;
    expect((await row(clientId))?.scopes).toContain("olliefms:stops:read");
    const narrower = loadConfig(cliEnv(t.url, { IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read" }));
    if (!t.authServer) throw new Error("built-in mode");
    await createBuiltinAccounts({
      db: t.db,
      config: narrower,
      authServer: t.authServer,
    }).prepare();
    expect((await row(clientId))?.scopes).toEqual([
      "openid",
      "profile",
      "email",
      "offline_access",
      "olliefms:trips:read",
    ]);
    const rows = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "idp dcr narrow"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ osUser: "(server)", result: "ok", detail: { clients: 1 } });
    // Nothing to narrow: no row.
    expect(await narrowDynamicClients(t.db, narrower)).toBe(0);
    expect(await t.db.select().from(adminAudit).where(eq(adminAudit.command, "idp dcr narrow"))).toHaveLength(
      1,
    );
  });
});

describe("review fixes (D3)", () => {
  it("refuses look-alike names of this server or an admin's client, with one message for every reason", async () => {
    await cli(
      t,
      ["idp", "client", "add", "--name", "Fleet Web", "--redirect-uri", "https://f2.example.com/cb"],
      {
        env: DCR_ENV,
      },
    );
    const bypasses = [
      "ollie\u200Dfms",
      "ollie\u00ADfms",
      "olliefms\u3164",
      "ollie\u2800fms",
      "olli\u034Fefms",
      "olliefms\uFE0F",
      "olliefms\u{E0041}",
      "ollie\u2062fms",
      "\uFF4F\uFF4C\uFF4C\uFF49\uFF45\uFF46\uFF4D\uFF53",
      "\u043Elliefms",
      "\u03BFlliefms",
      "Fleet  W\u0435b",
    ].map((escaped) => JSON.parse(`"${escaped}"`) as string);
    const messages = new Set<unknown>();
    for (const name of bypasses) {
      const res = await register({ redirect_uris: [REDIRECT], client_name: name });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(res.body.error).toBe("invalid_client_metadata");
      messages.add(res.body.error_description);
    }
    // Invisible characters are refused in any name, not only a look-alike.
    for (const escaped of ["Field\\u00ADNotes", "Field\\u3164Notes", "Field\\u2061Notes"]) {
      const res = await register({ redirect_uris: [REDIRECT], client_name: JSON.parse(`"${escaped}"`) });
      expect(res.status, escaped).toBe(400);
      messages.add(res.body.error_description);
    }
    const tooLong = await register({ redirect_uris: [REDIRECT], client_name: "x".repeat(101) });
    messages.add(tooLong.body.error_description);
    expect(messages.size).toBe(1);
    expect((await register({ redirect_uris: [REDIRECT], client_name: "Field Notes" })).status).toBe(201);
  });

  it("does not spend a network's token on a body of the wrong media type", async () => {
    const network = from("192.0.2.90");
    for (let i = 0; i < 3; i++) {
      const res = await t.app.request(
        "/idp/oauth2/register",
        { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" },
        network,
      );
      expect(res.status).toBe(400);
    }
    expect((await register({ redirect_uris: [REDIRECT] }, { env: network })).status).toBe(201);
    expect((await register({ redirect_uris: [REDIRECT] }, { env: network })).status).toBe(201);
  });

  it("answers the live cap with Retry-After, and keeps unused clients for 7 days", async () => {
    await clearDynamic();
    await seedDynamic(3, { createdAt: "6 days" });
    await seedDynamic(2, { createdAt: "8 days" });
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect(await dynamicCount()).toBe(4);
    // At the cap, never-used clients over a day old are pruned first: fill it with used ones.
    await clearDynamic();
    await seedDynamic(DCR_LIVE_MAX, { createdAt: "3 hours", lastUsedAt: "1 hour" });
    const full = await register({ redirect_uris: [REDIRECT] });
    expect(full.status).toBe(503);
    expect(Number(full.res.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});

describe("review follow-up", () => {
  it("at the live cap, prunes never-used clients older than a day before refusing", async () => {
    await clearDynamic();
    await seedDynamic(DCR_LIVE_MAX, { createdAt: "2 days" });
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(201);
    expect(await dynamicCount()).toBeLessThan(DCR_LIVE_MAX);
    // Under a day old, or used: kept, and the cap holds.
    await clearDynamic();
    await seedDynamic(DCR_LIVE_MAX / 2, { createdAt: "3 hours" });
    await seedDynamic(DCR_LIVE_MAX / 2, { createdAt: "3 days", lastUsedAt: "1 hour" });
    expect((await register({ redirect_uris: [REDIRECT] })).status).toBe(503);
    expect(await dynamicCount()).toBe(DCR_LIVE_MAX);
  });

  it("refuses the reviewers' look-alikes and names containing this server's, and keeps legitimate names", async () => {
    await clearDynamic();
    const refused = [
      "oIliefms",
      "o1liefms",
      "\u0585lliefms",
      "\u1D0Flliefms",
      "olliefm\u0455",
      "oll\u0131efms",
      "o\u0332lliefms",
      "olliefms login",
      "Sign in to OLLIEFMS",
      "0lliefms",
    ].map((escaped) => JSON.parse(`"${escaped}"`) as string);
    for (const name of refused) {
      const res = await register({ redirect_uris: [REDIRECT], client_name: name });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(res.body.error_description).toBe("client_name is not acceptable");
    }
    const accepted = [
      "\u06CC\u0627\u062F\u062F\u0627\u0634\u062A\u200C\u0647\u0627",
      "\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67 Family",
      "\u2764\uFE0F Notes",
      "Caf\u00E9",
      "\u0410\u0432\u0442\u043E",
    ].map((escaped) => JSON.parse(`"${escaped}"`) as string);
    for (const name of accepted) {
      const res = await register({ redirect_uris: [REDIRECT], client_name: name });
      expect(res.status, JSON.stringify(name)).toBe(201);
    }
  });
});
