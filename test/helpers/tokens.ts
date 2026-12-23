import { eq } from "drizzle-orm";
import { toWire } from "../../src/core/auth/prefix.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { user as userTable } from "../../src/db/schema/auth.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { entitledScopes } from "../../src/idp/roles.js";
import { from, type TestApp } from "./app.js";
import { oauthKit, pkce, queryOf, REDIRECT, RESOURCE } from "./oauth.js";

// A built-in caller as a client gets one: an access token from the
// authorization server at /idp, through the real code flow. Built-in mode only.

export type Signed = { token: string; headers: { authorization: string } };

// One first-party public client per app, allowed every scope the server
// offers, made with the app's signing key on first use.
const clients = new WeakMap<TestApp, Promise<string>>();

export function firstPartyClient(t: TestApp): Promise<string> {
  let made = clients.get(t);
  if (!made) {
    made = (async () => {
      if (!t.authServer) throw new Error("built-in mode only");
      await checkSigningKey(t.authServer, t.config);
      return (await oauthKit(t).client({ authMethod: "none", firstParty: true })).clientId;
    })();
    clients.set(t, made);
  }
  return made;
}

// Scope names as this app's clients send them, under its configured prefix.
const wire = (t: TestApp, scopes: readonly Scope[]) => scopes.map((s) => toWire(s, t.config.scopePrefix));

const signed = (token: string): Signed => ({ token, headers: { authorization: `Bearer ${token}` } });

async function userByName(t: TestApp, username: string) {
  const [row] = await t.db
    .select({ id: userTable.id, roles: userTable.roles, extraScopes: userTable.extraScopes })
    .from(userTable)
    .where(eq(userTable.username, username.toLowerCase()));
  if (!row) throw new Error(`no user ${username}`);
  return row;
}

// An access token for the user: the scopes given, else every scope the user
// is entitled to now. The authorization server grants requested ∩ entitled,
// and refuses (throws here) when that holds no API scope.
export async function accessTokenFor(t: TestApp, username: string, scopes?: readonly Scope[]) {
  const user = await userByName(t, username);
  const clientId = await firstPartyClient(t);
  const kit = oauthKit(t);
  const asked = scopes ?? entitledScopes(user.roles, user.extraScopes ?? []);
  const tokens = await kit.codeFlow({
    cookie: kit.idpCookie(await kit.issueSession(user.id)),
    clientId,
    scope: wire(t, asked).join(" "),
  });
  return signed(tokens.access_token);
}

// One password attempt at /idp/sign-in, as a browser makes it: authorize, the
// sign-in page, then the form post, from the address given. The post's answer
// (200 with a code in Location on success) and the PKCE verifier that spends the code.
export async function passwordAttempt(
  t: TestApp,
  username: string,
  password: string,
  options: { scopes?: readonly Scope[]; peer?: string } = {},
) {
  const clientId = await firstPartyClient(t);
  const peer = options.peer ?? "127.0.0.1";
  const jar = new Map<string, string>();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const take = (res: Response) => {
    for (const line of res.headers.getSetCookie()) {
      const pair = line.split(";")[0] ?? "";
      const at = pair.indexOf("=");
      jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
  };
  const get = async (path: string) => {
    const res = await t.app.request(
      new URL(path, RESOURCE).toString(),
      { headers: { cookie: cookie(), accept: "text/html" } },
      from(peer),
    );
    take(res);
    return res;
  };
  const { verifier, challenge } = pkce();
  const asked = wire(t, options.scopes ?? [SCOPE.meRead]);
  const authorize = await get(
    `/idp/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: asked.join(" "),
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    })}`,
  );
  const page = await (await get(authorize.headers.get("location") ?? "")).text();
  const field = (name: string) =>
    (new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "").replace(/&amp;/g, "&");
  const res = await t.app.request(
    `${RESOURCE}/idp/sign-in`,
    {
      method: "POST",
      headers: {
        cookie: cookie(),
        "content-type": "application/x-www-form-urlencoded",
        origin: RESOURCE,
      },
      body: new URLSearchParams({
        oauth_query: field("oauth_query"),
        csrf: field("csrf"),
        method: "password",
        username,
        password,
      }).toString(),
    },
    from(peer),
  );
  return { res, verifier, clientId };
}

// The same token, signed in by password at /idp/sign-in, for a test whose
// point is that a password works or stops working. Throws when the page does
// not sign the user in.
export async function signInWithPassword(
  t: TestApp,
  username: string,
  password: string,
  scopes?: readonly Scope[],
) {
  const { res, verifier, clientId } = await passwordAttempt(t, username, password, scopes ? { scopes } : {});
  const code = queryOf(res.headers.get("location") ?? "").get("code");
  if (res.status !== 200 || !code) throw new Error(`sign-in failed: ${res.status}`);
  const { res: tokenRes, body } = await oauthKit(t).tokenRequest({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: clientId,
    resource: RESOURCE,
  });
  if (tokenRes.status !== 200) throw new Error(`token: ${tokenRes.status}`);
  return signed(body.access_token as string);
}
