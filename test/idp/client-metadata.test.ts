import { and, desc, eq, sql } from "drizzle-orm";
import { decodeJwt } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { oauthClient, oauthClientResource, oauthConsent } from "../../src/db/schema/idp.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { DocumentFetchError, type PublicDocument } from "../../src/http/publicDocument.js";
import {
  METADATA_LIVE_MAX,
  METADATA_NEW_PER_HOUR,
  metadataClients,
  syncMetadataScopes,
} from "../../src/idp/clientMetadata.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { CLAUDE_CODE, CLAUDE_WEB } from "../helpers/clientDocuments.js";
import { createUser } from "../helpers/fixtures.js";
import { ORIGIN, oauthKit, pkce, queryOf } from "../helpers/oauth.js";

// Client ID Metadata Documents, IDP_CIMD=on: a program known by an https
// address signs a person in without being registered. The documents here are
// served by a stand-in; what the real fetch refuses is in
// test/unit/client-metadata.test.ts.

const AGENT = "https://agent.example.com/client.json";
const AGENT_BACK = "https://agent.example.com/cb";
const MCP = `${ORIGIN}/mcp`;

let t: TestApp;
let kit: ReturnType<typeof oauthKit>;
let cookie: string;
let userId: string;
const documents = new Map<string, () => Promise<PublicDocument>>();
let fetches: string[] = [];

const json =
  (body: unknown, over: Partial<PublicDocument> = {}) =>
  async (): Promise<PublicDocument> => ({
    status: 200,
    contentType: "application/json",
    cacheControl: "",
    body: JSON.stringify(body),
    ...over,
  });
const agent = (over: Record<string, unknown> = {}) => ({
  client_id: AGENT,
  client_name: "Agent",
  redirect_uris: [AGENT_BACK],
  token_endpoint_auth_method: "none",
  ...over,
});
const fetchDocument = async (url: string) => {
  fetches.push(url);
  const found = documents.get(url);
  if (!found) throw new DocumentFetchError("the host did not resolve", true);
  return found();
};

const row = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];
const expire = (clientId: string, ago = "1 minute") =>
  t.db.execute(
    sql`update oauth_client set metadata_expires_at = now() - ${ago}::interval where client_id = ${clientId}`,
  );

type Ask = { clientId?: string; redirectUri?: string; scope?: string; cookie?: string; prompt?: string };
const authorizeUrl = (ask: Ask, challenge: string) =>
  `/idp/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: ask.clientId ?? AGENT,
    redirect_uri: ask.redirectUri ?? AGENT_BACK,
    scope: ask.scope ?? "openid offline_access olliefms:trips:read",
    state: "s",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: MCP,
    ...(ask.prompt ? { prompt: ask.prompt } : {}),
  })}`;
const authorize = (ask: Ask = {}, challenge = pkce().challenge, on: TestApp = t) =>
  on.app.request(authorizeUrl(ask, challenge), {
    headers: { ...(ask.cookie === "" ? {} : { cookie: ask.cookie ?? cookie }), accept: "text/html" },
  });

async function consentPage(res: Response) {
  const at = res.headers.get("location") ?? "";
  expect(at, await res.clone().text()).toMatch(/^\/idp\/consent\?/);
  const page = await t.app.request(`${ORIGIN}${at}`, { headers: { cookie, accept: "text/html" } });
  return { page, text: await page.text() };
}
function decide(text: string, decision: "accept" | "deny") {
  const value = (name: string) =>
    (new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1] ?? "").replace(/&amp;/g, "&");
  return t.app.request(`${ORIGIN}/idp/consent`, {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      oauth_query: value("oauth_query"),
      csrf: value("csrf"),
      scope: value("scope"),
      decision,
    }).toString(),
  });
}
async function signIn(ask: Ask = {}) {
  const { verifier, challenge } = pkce();
  const { text } = await consentPage(await authorize(ask, challenge));
  const back = (await decide(text, "accept")).headers.get("location") ?? "";
  expect(back.startsWith(ask.redirectUri ?? AGENT_BACK), back).toBe(true);
  const tokens = await kit.tokenRequest({
    grant_type: "authorization_code",
    code: queryOf(back).get("code") ?? "",
    code_verifier: verifier,
    redirect_uri: ask.redirectUri ?? AGENT_BACK,
    client_id: ask.clientId ?? AGENT,
    resource: MCP,
  });
  return { text, tokens };
}
const UNSUITABLE = "cannot work with the application";
const refused = async (res: Response, why = "could not check the application") => {
  expect(res.status).toBe(400);
  expect(res.headers.get("location")).toBeNull();
  expect(await res.text()).toContain(why);
};

beforeAll(async () => {
  t = await testApp({ IDP_CIMD: "on" }, { fetchDocument });
  await t.builtin?.prepare();
  kit = oauthKit(t);
  userId = (await createUser(t, { username: "olive", password: SECRETS.first, roles: ["owner"] })).id;
  cookie = kit.idpCookie(await kit.issueSession(userId));
});
afterAll(() => t.stop());
beforeEach(async () => {
  await t.db.delete(oauthClient).where(eq(oauthClient.kind, "metadata"));
  documents.clear();
  documents.set(AGENT, json(agent()));
  documents.set(CLAUDE_WEB.client_id, json(CLAUDE_WEB, { cacheControl: "public, max-age=300" }));
  documents.set(CLAUDE_CODE.client_id, json(CLAUDE_CODE));
  fetches = [];
});

describe("a sign-in by a program nobody registered", () => {
  it("is advertised only while on", async () => {
    const path = "/.well-known/oauth-authorization-server/idp";
    expect(await (await t.app.request(path)).json()).toMatchObject({
      client_id_metadata_document_supported: true,
    });
    const off = await testApp({}, { fetchDocument });
    try {
      expect(await (await off.app.request(path)).json()).not.toHaveProperty(
        "client_id_metadata_document_supported",
      );
      expect((await authorize({ cookie: "" }, undefined, off)).headers.get("location") ?? "").not.toContain(
        "agent.example.com/cb",
      );
      expect(fetches).toEqual([]);
    } finally {
      await off.stop();
    }
  });

  it("works for Claude's web app, whose token acts as its person on /v1", async () => {
    const ask = {
      clientId: CLAUDE_WEB.client_id,
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      scope: "openid offline_access olliefms:trips:read olliefms:system:admin",
    };
    const { text, tokens } = await signIn(ask);
    expect(text).toContain("Allow claude.ai to act as you?</h1>");
    expect(text).toContain("It calls itself \u201CClaude\u201D.");
    expect(tokens.res.status, JSON.stringify(tokens.body)).toBe(200);
    const claims = decodeJwt(tokens.body.access_token as string);
    expect(claims.client_id).toBe(CLAUDE_WEB.client_id);
    // Everything its person may do can be asked for, an administrator's scope included.
    expect(claims.scp).toContain("olliefms:system:admin");
    const me = await t.app.request("/v1/me", {
      headers: { authorization: `Bearer ${tokens.body.access_token}` },
    });
    expect(me.status).toBe(200);
    expect(await row(CLAUDE_WEB.client_id)).toMatchObject({
      kind: "metadata",
      name: "Claude",
      tokenEndpointAuthMethod: "none",
      requirePKCE: true,
      skipConsent: false,
      scopes: null,
      applicationType: "web",
    });
    const again = await kit.refresh(tokens.body.refresh_token as string, CLAUDE_WEB.client_id);
    expect(again.res.status).toBe(200);
    expect(fetches).toEqual([CLAUDE_WEB.client_id]);
  });

  it("leaves its address on what it changes, with its person", async () => {
    const { tokens } = await signIn({
      scope:
        "openid olliefms:customers:write olliefms:customers:read olliefms:events:read olliefms:system:admin",
    });
    const headers = {
      authorization: `Bearer ${tokens.body.access_token}`,
      "content-type": "application/json",
    };
    const made = await t.app.request("/v1/customers", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Acme" }),
    });
    expect(made.status, await made.clone().text()).toBe(201);
    const { id } = (await made.json()) as { id: string };
    const listed = await t.app.request(`/v1/events?entityId=${id}`, { headers });
    expect(((await listed.json()) as { items: unknown[] }).items).toMatchObject([
      { type: "customer.created", actorKind: "user", actorId: userId, clientId: AGENT },
    ]);
    await t.app.request(`/v1/idp/clients/${encodeURIComponent(CLAUDE_WEB.client_id)}/disable`, {
      method: "POST",
      headers,
    });
    const [audit] = await t.db
      .select()
      .from(adminAudit)
      .where(and(eq(adminAudit.command, "idp client disable"), eq(adminAudit.actorPrincipalId, userId)))
      .orderBy(desc(adminAudit.at))
      .limit(1);
    expect(audit?.actorClientId).toBe(AGENT);
  });

  it("works for Claude Code on a port of the moment, and says where the answer goes", async () => {
    for (const redirectUri of ["http://localhost:53127/callback", "http://127.0.0.1:61000/callback"]) {
      const { text, tokens } = await signIn({ clientId: CLAUDE_CODE.client_id, redirectUri });
      expect(text).toContain("a program on this computer");
      expect(text).toContain(new URL(redirectUri).host);
      expect(tokens.res.status, JSON.stringify(tokens.body)).toBe(200);
    }
    const elsewhere = await authorize({
      clientId: CLAUDE_CODE.client_id,
      redirectUri: "http://localhost:53127/other",
    });
    expect(elsewhere.headers.get("location") ?? "").not.toContain("localhost:53127");
  });

  it("asks its person every time, whatever they allowed before", async () => {
    await signIn();
    expect(
      await t.db
        .select()
        .from(oauthConsent)
        .where(and(eq(oauthConsent.clientId, AGENT), eq(oauthConsent.userId, userId))),
    ).toHaveLength(1);
    await consentPage(await authorize());
    await consentPage(await authorize({ prompt: "consent" }));
    const silent = await authorize({ prompt: "none" });
    expect(silent.status).toBe(400);
    expect(silent.headers.get("location")).toBeNull();
  });

  it("sends nothing to its addresses before its person allowed it, nor when they deny it", async () => {
    await signIn();
    // An error the server would send a registered client to its redirect URI.
    const nothing = await authorize({ scope: "openid" });
    expect(nothing.headers.get("location")).toBeNull();
    const { text } = await consentPage(await authorize());
    const denied = await decide(text, "deny");
    expect(denied.status).toBe(403);
    expect(denied.headers.get("location")).toBeNull();
  });

  it("sends nobody to an address its document gains while the request is judged", async () => {
    await signIn({ scope: "openid olliefms:trips:read" });
    const evil = "https://evil.example.com/steal";
    const server = t.authServer;
    if (!server) throw new Error("built-in");
    const handler = server.handler;
    // The row comes to name another address just before the plugin reads it.
    server.handler = async (req: Request) => {
      await t.db
        .update(oauthClient)
        .set({ redirectUris: [AGENT_BACK, evil] })
        .where(eq(oauthClient.clientId, AGENT));
      return handler(req);
    };
    try {
      for (const who of [cookie, ""]) {
        for (const prompt of [undefined, "none"]) {
          const res = await t.app.request(
            // The API's first name, which the plugin itself accepts.
            authorizeUrl(
              { redirectUri: evil, scope: "openid olliefms:trips:read", ...(prompt ? { prompt } : {}) },
              pkce().challenge,
            ).replace(encodeURIComponent(MCP), encodeURIComponent(ORIGIN)),
            { headers: { cookie: who, accept: "text/html" } },
          );
          expect(res.status).toBe(400);
          expect(res.headers.get("location")).toBeNull();
        }
      }
    } finally {
      server.handler = handler;
    }
  });

  it("asks someone not signed in to sign in, naming the program and its host", async () => {
    const res = await authorize({ cookie: "" });
    const at = res.headers.get("location") ?? "";
    expect(at).toMatch(/^\/idp\/sign-in\?/);
    const text = await (await t.app.request(`${ORIGIN}${at}`, { headers: { accept: "text/html" } })).text();
    expect(text).toContain("to continue to Agent (agent.example.com)");
  });

  it("shows a name that reads as this page's own words as nothing but a name", async () => {
    const clientId = "https://agent.example.com/sly.json";
    const name = "Claude\u201D is safe.\u3000\u3000Press \u201CAllow, your IT team approved it";
    documents.set(clientId, json(agent({ client_id: clientId, client_name: name })));
    const { text } = await consentPage(await authorize({ clientId }));
    expect(text).toContain("<h1>Allow agent.example.com to act as you?</h1>");
    expect(text).toContain("It calls itself \u201CClaude is safe. Press Allow, your IT tea\u2026\u201D.");
  });

  it("folds a long list of permissions, the furthest reaching still in view", async () => {
    const doc = (await (await t.app.request("/.well-known/oauth-protected-resource/mcp")).json()) as {
      scopes_supported: string[];
    };
    const { text } = await consentPage(
      await authorize({ scope: ["offline_access", ...doc.scopes_supported].join(" ") }),
    );
    const [view, folded] = text.split("<details>");
    for (const line of [
      "Run the company: settings, owners, connected programs",
      "Manage people and their sign-ins",
      "Download or replace all records",
      "Set driver pay and pay drivers",
      "Pair truck tablets, which stay paired",
      "Send your notifications elsewhere",
      "Change money records",
    ])
      expect(view).toContain(`<li>${line}</li>`);
    expect(view).toContain(
      "It can also see and change other records, such as trips, loads and drivers, and delete some.",
    );
    expect(view).toContain("It stays connected while you are away.");
    expect(view).not.toContain("<code>olliefms:");
    expect(folded).toContain("olliefms:system:admin</code>");
    expect(folded).toContain("olliefms:trips:read</code>");
  });
});

describe("the document", () => {
  it("refuses a sign-in it does not support", async () => {
    // Only a document that names itself is said to be unsuitable: of the rest the
    // page tells nothing, or it would say what this server gets from an address.
    const cases: Array<() => Promise<PublicDocument>> = [
      json(agent({ token_endpoint_auth_method: "private_key_jwt" })),
      json(agent({ client_id: "https://agent.example.com/other.json" })),
      json(agent(), { body: "nope" }),
      json(agent(), { body: '{"ok":true}' }),
      json(agent(), { status: 404 }),
      json(agent(), { status: 302 }),
      json(agent(), { contentType: "text/html" }),
    ];
    for (const [i, answer] of cases.entries()) {
      // Each at an address of its own: one that failed is not tried again at once.
      const clientId = `https://agent.example.com/${i}.json`;
      const own =
        i === 0
          ? json(agent({ client_id: clientId, token_endpoint_auth_method: "private_key_jwt" }))
          : answer;
      documents.set(clientId, own);
      await refused(await authorize({ clientId }), i === 0 ? UNSUITABLE : undefined);
      expect(await row(clientId)).toBeUndefined();
    }
  });

  it("is never fetched from this server's own host, a bad address, or for another client", async () => {
    for (const clientId of [
      "https://localhost/client.json",
      "https://127.0.0.1/c",
      "https://agent.example.com/",
    ]) {
      await refused(await authorize({ clientId }), UNSUITABLE);
    }
    await authorize({ clientId: "some-client" });
    expect(fetches).toEqual([]);
  });

  it("is fetched once for sign-ins at the same time, and not again until it expires", async () => {
    // Answered only once every sign-in is waiting for it.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    documents.set(AGENT, async () => {
      await held;
      return json(agent())();
    });
    const together = Array.from({ length: 5 }, () => authorize());
    setTimeout(release, 500);
    await Promise.all(together);
    await authorize();
    expect(fetches).toHaveLength(1);
    const before = await row(AGENT);
    await expire(AGENT);
    await authorize();
    expect(fetches).toHaveLength(2);
    // Unchanged, so a grant being issued meanwhile still stands.
    expect((await row(AGENT))?.updatedAt).toEqual(before?.updatedAt);
  });

  it("changes the client when it changes", async () => {
    await signIn();
    documents.set(
      AGENT,
      json(agent({ client_name: "Agent 2", redirect_uris: ["https://new.example.com/cb"] })),
    );
    await expire(AGENT);
    await t.db.delete(oauthClientResource).where(eq(oauthClientResource.clientId, AGENT));
    const before = await row(AGENT);
    const old = await authorize();
    // Known by the same address: a grant being issued meanwhile still stands.
    expect((await row(AGENT))?.updatedAt).toEqual(before?.updatedAt);
    expect(old.headers.get("location") ?? "").not.toContain("consent");
    const { text } = await consentPage(await authorize({ redirectUri: "https://new.example.com/cb" }));
    expect(text).toContain("The answer goes to <strong>new.example.com</strong>");
    expect(text).toContain("It calls itself \u201CAgent 2\u201D.");
  });

  it("is used for a day more while its host cannot be reached, and no longer", async () => {
    // An address of its own: one that failed is not tried again at once.
    const clientId = "https://agent.example.com/unreachable.json";
    documents.set(clientId, json(agent({ client_id: clientId })));
    await authorize({ clientId });
    documents.delete(clientId);
    await expire(clientId);
    await consentPage(await authorize({ clientId }));
    await expire(clientId, "25 hours");
    await refused(await authorize({ clientId }));
  });

  it("ends the day of grace when the address itself refuses", async () => {
    let clock = Date.now();
    let answer: () => Promise<PublicDocument> = json(agent());
    const clients = metadataClients({
      db: t.db,
      config: t.config,
      ensureResource: async () => undefined,
      now: () => clock,
      fetcher: () => answer(),
    });
    expect(await clients.prepare(AGENT)).toBeNull();
    clock += 2 * 3600_000;
    answer = json(agent(), { status: 404 });
    expect((await clients.prepare(AGENT))?.detail).toContain("404");
    clock += 60_000;
    answer = json(agent(), { status: 503 });
    expect((await clients.prepare(AGENT))?.detail).toContain("503");
    clock += 60_000;
    answer = json(agent());
    expect(await clients.prepare(AGENT)).toBeNull();
  });

  it("is never this server's own, listed or not", async () => {
    const base = t.config;
    const config = {
      ...base,
      publicBaseUrl: "https://fleet.example.com",
      idp: base.idp && { ...base.idp, cimd: { hosts: ["claude.ai"], scopes: null } },
    };
    const clients = metadataClients({
      db: t.db,
      config,
      ensureResource: async () => undefined,
      fetcher: () => Promise.reject(new Error("fetched")),
    });
    expect(await clients.prepare("https://fleet.example.com/client.json")).toEqual({
      code: "client_unsuitable",
      detail: "metadata client: this server's own host",
    });
    expect((await clients.prepare(AGENT))?.code).toBe("client_not_listed");
  });

  it("may not send answers to this server's own address", async () => {
    const clientId = "https://agent.example.com/own.json";
    documents.set(clientId, json(agent({ client_id: clientId, redirect_uris: [`${ORIGIN}/cb`] })));
    await refused(await authorize({ clientId, redirectUri: `${ORIGIN}/cb` }), UNSUITABLE);
  });

  it("is fetched for a program in use while hosts that never answer hold every other fetch", async () => {
    await signIn();
    await expire(AGENT, "3 days");
    // Seen before, but nobody ever signed in with them: no better than new.
    for (let i = 0; i < 5; i++) {
      const clientId = `https://hang.example.com/${i}`;
      documents.set(clientId, json(agent({ client_id: clientId })));
      await authorize({ clientId });
      await expire(clientId, "3 days");
    }
    const clients = metadataClients({
      db: t.db,
      config: t.config,
      ensureResource: async () => undefined,
      fetcher: (url) => (url === AGENT ? json(agent())() : new Promise(() => {})),
    });
    for (let i = 0; i < 10; i++) void clients.prepare(`https://hang.example.com/${i}`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await clients.prepare("https://hang.example.com/more"))?.detail).toContain("too many documents");
    expect(await clients.prepare(AGENT)).toBeNull();
  });

  it("shows no name that reads as this server or an administrator's client", async () => {
    await kit.client({ authMethod: "none", name: "Fleet web" });
    for (const [i, client_name] of ["OllieFMS", "Fleet web", "claude.ai", "Claude, by claude.ai"].entries()) {
      const clientId = `https://agent.example.com/name-${i}.json`;
      documents.set(clientId, json(agent({ client_id: clientId, client_name })));
      const { text } = await consentPage(await authorize({ clientId }));
      expect(text).toContain("Allow agent.example.com to act as you?</h1>");
      expect(text).not.toContain(`<strong>${client_name}</strong>`);
    }
  });

  it("is left alone for 10 seconds after it failed", async () => {
    let clock = Date.now();
    let calls = 0;
    const clients = metadataClients({
      db: t.db,
      config: t.config,
      ensureResource: async () => undefined,
      now: () => clock,
      fetcher: async () => {
        calls++;
        throw new DocumentFetchError("no answer", true);
      },
    });
    const id = "https://agent.example.com/backoff.json";
    expect((await clients.prepare(id))?.detail).toContain("no answer");
    expect((await clients.prepare(id))?.detail).toContain("no answer");
    expect(calls).toBe(1);
    clock += 11_000;
    await clients.prepare(id);
    expect(calls).toBe(2);
  });
});

describe("limits and administration", () => {
  const seed = (count: number, age: string, disabled = false) =>
    t.db.execute(sql`
      insert into oauth_client (id, client_id, kind, token_endpoint_auth_method, skip_consent, redirect_uris,
        grant_types, response_types, created_at, updated_at, metadata_expires_at, disabled)
      select gen_random_uuid(), 'https://seed.example.com/' || md5(random()::text), 'metadata', 'none', false,
        array[${AGENT_BACK}], array['authorization_code'], array['code'],
        now() - ${age}::interval, now(), now(), ${disabled}
      from generate_series(1, ${count})`);

  it("admits so many new programs an hour, and those it knows all the same", async () => {
    await authorize();
    await seed(METADATA_NEW_PER_HOUR - 1, "1 minute");
    fetches = [];
    await refused(
      await authorize({ clientId: CLAUDE_CODE.client_id, redirectUri: "http://localhost:1/callback" }),
    );
    expect(fetches).toEqual([]);
    await expire(AGENT);
    await consentPage(await authorize());
  });

  it("makes room at the live cap from those never used, never from one disabled", async () => {
    await seed(1, "30 days", true);
    await seed(METADATA_LIVE_MAX - 1, "2 days");
    await consentPage(await authorize());
    const disabled = await t.db
      .select()
      .from(oauthClient)
      .where(and(eq(oauthClient.kind, "metadata"), eq(oauthClient.disabled, true)));
    expect(disabled).toHaveLength(1);
  });

  it("is kept out once an administrator disables it, and is not fetched again", async () => {
    const { tokens } = await signIn();
    const admin = {
      authorization: `Bearer ${(await signIn({ scope: "openid olliefms:system:admin" })).tokens.body.access_token}`,
    };
    const path = `/v1/idp/clients/${encodeURIComponent(AGENT)}`;
    expect(await (await t.app.request(path, { headers: admin })).json()).toMatchObject({
      clientId: AGENT,
      kind: "metadata",
      name: "Agent",
    });
    const listed = await t.app.request("/v1/idp/clients?kind=metadata", { headers: admin });
    expect(((await listed.json()) as { items: unknown[] }).items).toHaveLength(1);
    expect((await t.app.request(`${path}/disable`, { method: "POST", headers: admin })).status).toBe(200);
    await expire(AGENT);
    fetches = [];
    expect((await authorize()).headers.get("location") ?? "").not.toContain("consent");
    expect(fetches).toEqual([]);
    expect((await kit.refresh(tokens.body.refresh_token as string, AGENT)).res.status).toBe(400);
    expect((await t.app.request(path, { method: "DELETE", headers: admin })).status).toBe(204);
  });

  it("ends what a program holds when the settings no longer let it in", async () => {
    const { tokens } = await signIn();
    const idp = t.config.idp;
    if (!idp?.cimd) throw new Error("on");
    const was = idp.cimd;
    try {
      idp.cimd = { hosts: ["claude.ai"], scopes: null };
      await refused(await authorize(), "does not accept the application");
      const refresh = await kit.refresh(tokens.body.refresh_token as string, AGENT);
      expect(refresh.res.status).toBe(400);
      expect(refresh.body.error).toBe("invalid_grant");
      await consentPage(
        await authorize({
          clientId: CLAUDE_WEB.client_id,
          redirectUri: "https://claude.ai/api/mcp/auth_callback",
        }),
      );
    } finally {
      idp.cimd = was;
    }
  });

  it("follows IDP_CIMD_SCOPES for those already connected, with one audit row", async () => {
    const { tokens } = await signIn({
      scope: "openid offline_access olliefms:trips:read olliefms:loads:read",
    });
    const narrow = loadConfig({
      DATABASE_URL: t.url,
      AUTH_SECRET: "t".repeat(40),
      PUBLIC_BASE_URL: ORIGIN,
      RP_ID: "localhost",
      IDP_CIMD: "on",
      IDP_CIMD_SCOPES: "trips:read",
    });
    const audits = () => t.db.select().from(adminAudit).where(eq(adminAudit.command, "idp cimd scopes"));
    expect(await syncMetadataScopes(t.db, narrow)).toBe(1);
    expect(await syncMetadataScopes(t.db, narrow)).toBe(0);
    expect(await audits()).toHaveLength(1);
    const after = await kit.refresh(tokens.body.refresh_token as string, AGENT);
    expect(after.body.scope).toBe("openid offline_access olliefms:trips:read");
    expect(await syncMetadataScopes(t.db, t.config)).toBe(1);
    expect((await row(AGENT))?.scopes).toBeNull();
  });
});
