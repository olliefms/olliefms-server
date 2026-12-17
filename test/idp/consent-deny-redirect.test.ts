import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RateLimiter } from "../../src/core/http/limiter.js";
import { oauthConsent } from "../../src/db/schema/idp.js";
import { registerClient } from "../../src/idp/clients.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";

// A self-registered client's redirect address is chosen by whoever registered
// it. Until the signed-in user has a consent row for that client, the identity
// provider must not send the browser there: not from authorize, and not when
// the user denies the consent page. Allowing still stores consent and returns
// a code to the address the user just accepted. An admin-registered client is
// unchanged: its denial is delivered to the address the operator registered.

const ORIGIN = "http://localhost:3000";
const RESOURCE = ORIGIN;
const ATTACKER = "https://phish.example/cb";
const OTHER = "https://other.example/cb";
const OPERATOR = "https://office.example/cb";

let t: TestApp;
let net = 0;
const fresh = () => from(`198.51.${(net++ % 250) + 1}.9`);

async function registerDynamic(redirectUri: string) {
  const res = await t.app.request(
    "/idp/oauth2/register",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirectUri] }),
    },
    fresh(),
  );
  const body = (await res.json()) as { client_id?: string };
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.client_id as string;
}

const challenge = () =>
  createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");

function authorizeUrl(clientId: string, redirectUri: string, extra: Record<string, string> = {}) {
  return `/idp/oauth2/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid olliefms:trips:read",
    state: "registrant-state",
    code_challenge: challenge(),
    code_challenge_method: "S256",
    resource: RESOURCE,
    ...extra,
  })}`;
}

const unescapeHtml = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#96;/g, "`")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

const field = (page: string, name: string) =>
  unescapeHtml(new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "");

// Where a response sends the browser, resolved against the identity provider.
function destination(res: Response): URL | null {
  const location = res.headers.get("location");
  if (!location) return null;
  return new URL(location, ORIGIN);
}

// An off-site navigation is one whose origin is not the identity provider's.
function leavesIssuer(res: Response): boolean {
  const url = destination(res);
  return url !== null && url.origin !== ORIGIN;
}

let userId: string;
let cookie: string;

beforeAll(async () => {
  t = await testApp({ IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read" }, { limiter: new RateLimiter() });
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
  userId = (await createUser(t, { username: "nora", password: SECRETS.first, roles: ["dispatcher"] })).id;
  const kit = oauthKit(t);
  cookie = kit.idpCookie(await kit.issueSession(userId));
});
afterAll(async () => {
  await t.stop();
});

// The consent page the authorize request showed, then the posted decision.
async function decide(
  clientId: string,
  redirectUri: string,
  decision: "accept" | "deny",
  extra: Record<string, string> = {},
) {
  const authorize = await t.app.request(`${ORIGIN}${authorizeUrl(clientId, redirectUri, extra)}`, {
    headers: { accept: "text/html", cookie },
  });
  const shown = destination(authorize);
  expect(leavesIssuer(authorize), authorize.headers.get("location") ?? "").toBe(false);
  expect(shown?.pathname, authorize.headers.get("location") ?? "").toBe("/idp/consent");
  const page = await t.app.request(`${ORIGIN}${shown?.pathname}${shown?.search}`, {
    headers: { accept: "text/html", cookie },
  });
  const text = await page.text();
  expect(page.status, text.slice(0, 200)).toBe(200);
  expect(text).toContain('value="deny"');
  const posted = await t.app.request(`${ORIGIN}/idp/consent`, {
    method: "POST",
    headers: {
      cookie,
      origin: ORIGIN,
      accept: "text/html",
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      oauth_query: field(text, "oauth_query"),
      csrf: field(text, "csrf"),
      scope: field(text, "scope"),
      decision,
    }).toString(),
  });
  return { authorize, posted };
}

const consentRows = (clientId: string) =>
  t.db
    .select({ id: oauthConsent.id })
    .from(oauthConsent)
    .where(and(eq(oauthConsent.clientId, clientId), eq(oauthConsent.userId, userId)));

describe("consent denial for a self-registered client", () => {
  it("keeps the browser on the identity provider when the user has no consent for that client", async () => {
    const clientId = await registerDynamic(ATTACKER);
    const { posted } = await decide(clientId, ATTACKER, "deny");
    expect(leavesIssuer(posted), posted.headers.get("location") ?? "(no location)").toBe(false);
    // Denying did not grant the client the consent that later requests redirect on.
    expect(await consentRows(clientId)).toHaveLength(0);
    const again = await t.app.request(`${ORIGIN}${authorizeUrl(clientId, ATTACKER)}`, {
      headers: { accept: "text/html", cookie },
    });
    expect(leavesIssuer(again)).toBe(false);
    expect(destination(again)?.searchParams.get("code") ?? null).toBeNull();
  });

  it("does not treat consent for a different client as consent for this one", async () => {
    const allowed = await registerDynamic(OTHER);
    const accepted = await decide(allowed, OTHER, "accept");
    const acceptedAt = destination(accepted.posted);
    expect(acceptedAt?.origin).toBe("https://other.example");
    expect(acceptedAt?.searchParams.get("code")).toBeTruthy();
    expect(await consentRows(allowed)).toHaveLength(1);

    const clientId = await registerDynamic(ATTACKER);
    const { posted } = await decide(clientId, ATTACKER, "deny");
    expect(leavesIssuer(posted), posted.headers.get("location") ?? "(no location)").toBe(false);
    expect(await consentRows(clientId)).toHaveLength(0);
    const again = await t.app.request(`${ORIGIN}${authorizeUrl(clientId, ATTACKER)}`, {
      headers: { accept: "text/html", cookie },
    });
    expect(leavesIssuer(again)).toBe(false);
    expect(destination(again)?.searchParams.get("code") ?? null).toBeNull();
  });

  it("returns to the client after the user allows, and a later denial may, without a code", async () => {
    const clientId = await registerDynamic(ATTACKER);
    const accepted = await decide(clientId, ATTACKER, "accept");
    const acceptedAt = destination(accepted.posted);
    expect(acceptedAt?.origin).toBe("https://phish.example");
    expect(acceptedAt?.searchParams.get("code")).toBeTruthy();
    expect(acceptedAt?.searchParams.get("error")).toBeNull();
    expect(await consentRows(clientId)).toHaveLength(1);

    const denied = await decide(clientId, ATTACKER, "deny", { prompt: "consent" });
    const deniedAt = destination(denied.posted);
    expect(deniedAt?.origin).toBe("https://phish.example");
    expect(deniedAt?.searchParams.get("code") ?? null).toBeNull();
  });

  it("still delivers a denial to an admin-registered client", async () => {
    const made = await t.db.transaction((tx) =>
      registerClient(tx, RESOURCE, {
        name: "Office",
        redirectUris: [OPERATOR],
        postLogoutRedirectUris: [],
        authMethod: "none",
        scopes: ["olliefms:trips:read"],
        firstParty: false,
      }),
    );
    const { posted } = await decide(made.clientId, OPERATOR, "deny");
    const landed = destination(posted);
    expect(landed?.origin).toBe("https://office.example");
    expect(landed?.searchParams.get("code") ?? null).toBeNull();
    expect(landed?.searchParams.get("state")).toBe("registrant-state");
  });
});
