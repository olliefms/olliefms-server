import { createHash, createHmac, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type pg from "pg";
import { createSessionIssuer } from "../../src/idp/betterAuth.js";
import { type ClientSpec, registerClient } from "../../src/idp/clients.js";
import type { TestApp } from "./app.js";

// The built-in authorization server driven as a client drives it, for tests
// that need more than one flow file's helpers. issueSession makes an IdP
// session (kind "idp") the way the sign-in page does, without the page; a
// narrowed one is a legacy session (only the legacy sign-in narrows), which
// the authorization server refuses. test/idp/signin-pages.test.ts drives the
// pages themselves.

export const ORIGIN = "http://localhost:3000";
export const ISSUER = `${ORIGIN}/idp`;
export const RESOURCE = ORIGIN;
export const REDIRECT = "https://app.example.com/callback";
export const LOGOUT = "https://app.example.com/bye";

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export const queryOf = (location: string) => new URL(location, ORIGIN).searchParams;

export type Tokens = { access_token: string; refresh_token?: string; id_token?: string; scope: string };

export function oauthKit(t: TestApp) {
  const issueSession = async (userId: string, scopes: string[] | null = null) => {
    if (scopes !== null) return createSessionIssuer(t.auth)(userId, scopes);
    if (!t.authServer) throw new Error("built-in mode only");
    const ctx = await t.authServer.$context;
    const session = await ctx.internalAdapter.createSession(userId);
    if (!session?.token) throw new Error("no IdP session");
    return session.token as string;
  };
  // A legacy (/v1/auth) session, which is never an IdP session.
  const issueLegacySession = (userId: string, scopes: string[] | null = null) =>
    createSessionIssuer(t.auth)(userId, scopes);

  // The authorization server's session cookie for a session token, signed as
  // better-auth signs it.
  const idpCookie = (token: string): string => {
    const sig = createHmac("sha256", t.config.authSecret).update(token).digest("base64");
    return `olliefms-idp.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
  };

  const client = (spec: Partial<ClientSpec> & { authMethod: ClientSpec["authMethod"] }) =>
    t.db.transaction((tx) =>
      registerClient(tx, RESOURCE, {
        name: "test client",
        redirectUris: [REDIRECT],
        postLogoutRedirectUris: [LOGOUT],
        scopes: null,
        firstParty: false,
        ...spec,
      }),
    );

  async function authorize(input: { clientId: string; scope: string; cookie: string; challenge: string }) {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: input.clientId,
      redirect_uri: REDIRECT,
      scope: input.scope,
      state: "st-1",
      code_challenge: input.challenge,
      code_challenge_method: "S256",
      resource: RESOURCE,
    });
    const res = await t.app.request(`/idp/oauth2/authorize?${params}`, {
      headers: { cookie: input.cookie, accept: "text/html" },
    });
    return res.headers.get("location") ?? "";
  }

  async function tokenRequest(form: Record<string, string>, headers: Record<string, string> = {}) {
    const res = await t.app.request("/idp/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(form).toString(),
    });
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // A failure with no JSON body: nothing was issued.
    }
    return { res, body };
  }

  // A code for the session behind the cookie, and the form that spends it.
  async function code(input: { cookie: string; scope: string; clientId: string }) {
    const { verifier, challenge } = pkce();
    const location = await authorize({ ...input, challenge });
    const value = queryOf(location).get("code");
    if (!value) throw new Error(`no code: ${location}`);
    return {
      grant_type: "authorization_code",
      code: value,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: input.clientId,
      resource: RESOURCE,
    };
  }

  async function codeFlow(input: { cookie: string; scope: string; clientId: string }) {
    const { res, body } = await tokenRequest(await code(input));
    if (res.status !== 200) throw new Error(`token: ${res.status} ${JSON.stringify(body)}`);
    return body as unknown as Tokens;
  }

  const refresh = (token: string, clientId: string) =>
    tokenRequest({ grant_type: "refresh_token", refresh_token: token, client_id: clientId });

  return {
    issueSession,
    issueLegacySession,
    idpCookie,
    client,
    authorize,
    tokenRequest,
    code,
    codeFlow,
    refresh,
  };
}

// A gate a test closes to stop a statement half-way: a trigger on the table
// waits on an advisory lock the test holds, so the test can run something else
// in between and then let the statement go on.
export const GATE_FUNCTION = sql.raw(`
  create or replace function test_gate() returns trigger language plpgsql as $$
  begin
    perform pg_advisory_lock_shared(tg_argv[0]::bigint);
    perform pg_advisory_unlock_shared(tg_argv[0]::bigint);
    return coalesce(new, old);
  end $$`);

export async function closeGate(pool: pg.Pool, key: number) {
  const holder = await pool.connect();
  await holder.query("select pg_advisory_lock($1::bigint)", [key]);
  return {
    // Until a statement is waiting at the gate.
    waiting: async () => {
      for (let i = 0; i < 400; i++) {
        const { rows } = await pool.query<{ n: string }>(
          "select count(*) as n from pg_locks where locktype = 'advisory' and objid = $1 and not granted",
          [key],
        );
        if (Number(rows[0]?.n) > 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`nothing reached gate ${key}`);
    },
    open: async () => {
      await holder.query("select pg_advisory_unlock($1::bigint)", [key]);
      holder.release();
    },
  };
}
