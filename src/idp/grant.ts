import type { VerificationValue } from "@better-auth/oauth-provider";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { covers, isScope, type Scope, toWire } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { session as sessionTable } from "../db/schema/auth.js";
import { oauthClient } from "../db/schema/idp.js";
import { findActiveAccount } from "./account.js";
import { companySignInOwed } from "./companySignIn/rule.js";
import { usableIdpSession } from "./idpSession.js";
import { entitledScopes } from "./roles.js";

// The scope rule of the built-in authorization server: a code or token carries
// requested ∩ the user's entitlement now ∩ the client's allowed scopes, and
// nothing at all while the account is not active or the IdP session is not
// usable. The plugin does not know the rule; src/idp/authServer.ts and
// src/idp/oauthRoutes.ts apply it on every path that mints a code or a token:
//
//   authorize    oauthRoutes: unknown and client-disallowed scopes dropped,
//                resource required, before the plugin sees the request
//   post-login   postLogin.shouldRedirect: an account, session or request that
//                would get nothing is sent to access_denied
//   every code   narrowAuthorizationCode, the verification create hook: the
//                stored scope is rewritten to the rule, or no code is stored
//                (consent skipped, consent given, post-login dispatch alike)
//   token        oauthRoutes: a code's account and session checked again, a
//                refresh re-narrowed to the entitlement now
//   every token  assertIssuable (customAccessTokenClaims): a token past the
//                rule is refused, whatever path led there
//
// The rule is computed per call from the database. Nothing is cached.

// The OpenID Connect scopes the server accepts besides the catalog's.
export const OIDC_SCOPES = ["openid", "profile", "email", "offline_access"] as const;
const OIDC: ReadonlySet<string> = new Set(OIDC_SCOPES);
export const isOidcScope = (name: string): boolean => OIDC.has(name);

export type Grant = {
  // Wire names in request order, once each: the OpenID Connect scopes asked
  // for and the API scopes the entitlement covers.
  scopes: string[];
  // The API scopes among them, short names.
  api: Scope[];
};

// requested ∩ entitled, then ∩ allowed when the client limits its scopes
// (null: no limit beyond the server's). A wire name that is not an OpenID
// Connect scope, lacks the prefix or is not in the catalog is dropped. A held
// plain scope covers its :self form, never the reverse.
export function grantScopes(
  requested: readonly string[],
  entitled: readonly Scope[] | null,
  prefix: string,
  allowed: readonly string[] | null = null,
): Grant {
  const permitted = allowed ? new Set(allowed) : null;
  const scopes: string[] = [];
  const api: Scope[] = [];
  for (const name of new Set(requested)) {
    if (name === "" || (permitted && !permitted.has(name))) continue;
    if (isOidcScope(name)) {
      scopes.push(name);
      continue;
    }
    const short = name.startsWith(prefix) ? name.slice(prefix.length) : null;
    if (short === null || !isScope(short)) continue;
    // A client-credentials grant has no user: the client's own list is the
    // entitlement (the plugin checks it), so only the catalog filter applies.
    if (entitled !== null && !covers(entitled, short)) continue;
    // Exactly the requested name, which toWire gives back.
    scopes.push(toWire(short, prefix));
    api.push(short);
  }
  return { scopes, api };
}

type Store = Db | Tx;

// What the user may hold now, or null when the account (user and principal)
// is not active or does not exist.
export async function entitlementOf(store: Store, userId: string): Promise<Scope[] | null> {
  const account = await findActiveAccount(store, userId);
  return account ? entitledScopes(account.roles, account.extraScopes ?? []) : null;
}

// Whether a session may stand behind a grant: it exists, belongs to the user,
// is an IdP session (kind "idp"), and is within its idle and absolute lifetime.
export async function fullSessionOf(store: Store, sessionId: string, userId: string): Promise<boolean> {
  const [row] = await store
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(and(eq(sessionTable.id, sessionId), eq(sessionTable.userId, userId), usableIdpSession()))
    .limit(1);
  return row !== undefined;
}

// A client's allowed scopes (null: any the server offers), or undefined when
// it does not exist or is disabled.
export async function clientScopesOf(
  store: Store,
  clientId: string,
): Promise<{ allowed: string[] | null } | undefined> {
  const [row] = await store
    .select({ scopes: oauthClient.scopes, disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (!row || row.disabled) return undefined;
  return { allowed: row.scopes ?? null };
}

export type Refusal =
  | "account_inactive"
  | "company_sign_in_owed"
  | "session_unusable"
  | "client_unusable"
  | "no_api_scope";
export type Assessment = { ok: true; grant: Grant } | { ok: false; refusal: Refusal };

// The rule for one user grant. sessionId is checked when given; clientId
// limits the grant to the client's scopes when given.
export async function assessUserGrant(
  store: Store,
  prefix: string,
  input: { userId: string; sessionId?: string | null; clientId?: string; requested: readonly string[] },
): Promise<Assessment> {
  const entitled = await entitlementOf(store, input.userId);
  if (!entitled) return { ok: false, refusal: "account_inactive" };
  if (await companySignInOwed(store, input.userId)) return { ok: false, refusal: "company_sign_in_owed" };
  if (input.sessionId !== undefined) {
    if (input.sessionId === null || !(await fullSessionOf(store, input.sessionId, input.userId))) {
      return { ok: false, refusal: "session_unusable" };
    }
  }
  let allowed: string[] | null = null;
  if (input.clientId !== undefined) {
    const client = await clientScopesOf(store, input.clientId);
    if (!client) return { ok: false, refusal: "client_unusable" };
    allowed = client.allowed;
  }
  const grant = grantScopes(input.requested, entitled, prefix, allowed);
  if (grant.api.length === 0) return { ok: false, refusal: "no_api_scope" };
  return { ok: true, grant };
}

export const splitScope = (scope: string | null | undefined): string[] =>
  (scope ?? "").split(" ").filter((name) => name !== "");

// The authorization code as the plugin stores it in verification.value
// (@better-auth/oauth-provider 1.7.29, redirectWithAuthorizationCode). Only the
// fields read or rewritten here are named; the rest is kept as it is. A value
// of any other shape is refused, so a change in the plugin stops codes from
// being issued rather than letting one through unnarrowed.
export const AuthorizationCodeValue = z
  .object({
    type: z.literal("authorization_code"),
    query: z
      .object({
        client_id: z.string().min(1),
        scope: z.string(),
        resource: z.union([z.string(), z.array(z.string())]).optional(),
      })
      .passthrough(),
    userId: z.string().min(1),
    sessionId: z.string().min(1),
    resource: z.array(z.string()).optional(),
  })
  .passthrough();

// Fails to compile when the plugin's own type for these fields changes.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;
export type VerificationValuePin = [
  Expect<Same<VerificationValue["type"], "authorization_code">>,
  Expect<Same<VerificationValue["userId"], string>>,
  Expect<Same<VerificationValue["sessionId"], string>>,
  Expect<Same<VerificationValue["resource"], string[] | undefined>>,
  Expect<Same<VerificationValue["query"]["client_id"], string>>,
  Expect<Same<VerificationValue["query"]["scope"], string | undefined>>,
];

// The resources a code or token names, as a list.
export const resourceList = (value: string | string[] | undefined): string[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

export type CodeNarrowing = { ok: true; value: string } | { ok: false; refusal: Refusal | "malformed" };

// The verification create hook's decision for one stored value: the value with
// its scope rewritten to the rule, or a refusal (no code is stored). The code
// must name exactly the API resource, so the token it buys is a JWT for it.
export async function narrowAuthorizationCode(
  store: Store,
  settings: { prefix: string; apiResource: string },
  raw: unknown,
): Promise<CodeNarrowing> {
  if (typeof raw !== "string") return { ok: false, refusal: "malformed" };
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, refusal: "malformed" };
  }
  const parsed = AuthorizationCodeValue.safeParse(json);
  if (!parsed.success) return { ok: false, refusal: "malformed" };
  const value = parsed.data;
  const resources = [...new Set([...(value.resource ?? []), ...resourceList(value.query.resource)])];
  if (resources.length !== 1 || resources[0] !== settings.apiResource) {
    return { ok: false, refusal: "malformed" };
  }
  const assessed = await assessUserGrant(store, settings.prefix, {
    userId: value.userId,
    sessionId: value.sessionId,
    clientId: value.query.client_id,
    requested: splitScope(value.query.scope),
  });
  if (!assessed.ok) return assessed;
  return {
    ok: true,
    value: JSON.stringify({ ...value, query: { ...value.query, scope: assessed.grant.scopes.join(" ") } }),
  };
}
