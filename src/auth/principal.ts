import { and, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../app.js";
import { builtinPrincipalOf, findPrincipalBySubject } from "../core/auth/directory.js";
import { type IssuerVerifier, looksLikeJws } from "../core/auth/issuer.js";
import type { Provisioner } from "../core/auth/provisioning.js";
import { covers, hasScope, type Scope } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  principal as principalTable,
  session as sessionTable,
  user as userTable,
} from "../db/schema/index.js";
import { resourceMetadataUrl } from "../http/challenges.js";
import {
  dependencyUnavailable,
  insufficientScope,
  internalError,
  invalidToken,
  type Problem,
  principalAmbiguous,
  principalDisabled,
  principalNotProvisioned,
  unauthenticated,
  userinfoRefused,
  userinfoUnavailable,
} from "../http/problems.js";
import { routeAuthFor } from "../policy/credentials.js";
import { accountActive, findActiveAccount } from "./account.js";
import { coveredScopes, entitledScopes, scopesEqual } from "./roles.js";

// kind is the credential presented. principalId is who the caller is, and what
// events, idempotency keys and domain rows record. userId is the account behind
// the credential, for the routes about that account. label and displayName come
// from the principal directory, and label grants nothing. scopes is what the
// caller holds now. A principal with none is still signed in.
type Base = {
  principalId: string;
  label: "user";
  displayName: string;
  userId: string;
  scopes: Scope[];
  driverProfileId?: string;
};
// An access token from the one trusted issuer. principalId is the directory row
// found by (issuer, subject). label is service when sub equals the client id
// (client credentials), otherwise user, and is computed per request. There is
// no account behind it, so no userId: routes about an account do not apply.
export type TokenPrincipal = {
  kind: "token";
  principalId: string;
  label: "user" | "service";
  issuer: string;
  subject: string;
  clientId: string;
  displayName: string;
  scopes: Scope[];
  driverProfileId?: string;
  expiresAt: Date;
};
export type Principal =
  | (Base & { kind: "user"; sessionId: string; scopedDown: boolean })
  | (Base & { kind: "apikey"; apiKeyId: string; scopedDown: boolean })
  | TokenPrincipal
  // Reserved for the signed-device phase (RFC 9421 signed requests).
  | { kind: "device"; deviceId: string; assetId?: string }
  | { kind: "anonymous" };

// What /v1/me reports about a signed-in caller besides the principal. expiresAt is
// that of the session or API key presented, and null for a key that does not expire.
export type Caller = { username: string | null; expiresAt: Date | null };

// Every kind that is signed in and holds scopes.
export type SignedIn = Exclude<Principal, { kind: "device" } | { kind: "anonymous" }>;
export const isSignedIn = (p: Principal): p is SignedIn => p.kind !== "device" && p.kind !== "anonymous";

// resolvePrincipal sets principal and scopePrefix, and in external mode
// resourceMetadata, which challenges name. caller is absent for an anonymous
// request. authError is set when a credential was presented and refused: the
// principal is then anonymous, and every route that needs a caller answers
// with authError instead of the generic 401. A public route ignores it; in
// external mode its credential is not even judged.
export type PrincipalEnv = {
  Variables: {
    principal: Principal;
    caller?: Caller;
    scopePrefix: string;
    resourceMetadata?: string;
    authError?: Problem;
  };
};

// An active account: the user, and the principal it resolves to.
type AccountRow = {
  id: string;
  roles: string[];
  extraScopes: string[] | null;
  principalId: string;
  displayName: string;
};
// scopes is the list a narrowed sign-in asked for, or null for a session that
// was not narrowed.
type SessionRow = { id: string; scopes: string[] | null };

const identityOf = (account: AccountRow) => ({
  principalId: account.principalId,
  label: "user" as const,
  displayName: account.displayName,
  userId: account.id,
});

export function principalFromUser(
  account: AccountRow,
  session: SessionRow,
  driverProfileId: string | null,
): Principal & { kind: "user" } {
  const entitled = entitledScopes(account.roles, account.extraScopes ?? []);
  return {
    kind: "user",
    ...identityOf(account),
    sessionId: session.id,
    // Recomputed on every resolve, so a demotion reaches a narrowed session too.
    // An empty list is a narrowed session with nothing, not an unrestricted one.
    scopes: session.scopes === null ? entitled : coveredScopes(entitled, session.scopes),
    // From the column, never from comparing sets: a session narrowed to the whole
    // entitlement stays narrowed.
    scopedDown: session.scopes !== null,
    ...(driverProfileId ? { driverProfileId } : {}),
  };
}

export function principalFromApiKey(
  account: AccountRow,
  keyId: string,
  narrowed: string[] | null,
  driverProfileId: string | null,
): Principal & { kind: "apikey" } {
  const ownerScopes = entitledScopes(account.roles, account.extraScopes ?? []);
  // A stored wildcard or unknown name grants nothing, whatever the owner holds.
  const scopes = narrowed ? coveredScopes(ownerScopes, narrowed) : ownerScopes;
  return {
    kind: "apikey",
    ...identityOf(account),
    apiKeyId: keyId,
    scopes,
    scopedDown: narrowed !== null && !scopesEqual(scopes, ownerScopes),
    ...(driverProfileId ? { driverProfileId } : {}),
  };
}

// The scope list in an API key's metadata, or null for a key that names none.
function keyScopes(metadata: unknown): string[] | null {
  return (metadata as { scopes?: string[] } | null)?.scopes ?? null;
}

// The device row, not a cached session. A revoke that has committed is visible
// on the next request even when the session row is still there.
export async function sessionDeviceId(db: Db, sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ deviceSessionId: sessionTable.deviceSessionId })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId));
  return row?.deviceSessionId ?? null;
}

export async function sessionDeviceBound(db: Db, sessionId: string): Promise<boolean> {
  return (await sessionDeviceId(db, sessionId)) != null;
}

export async function sessionDeviceRevoked(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({
      deviceSessionId: sessionTable.deviceSessionId,
      deviceId: deviceSessions.id,
      revokedAt: deviceSessions.revokedAt,
    })
    .from(sessionTable)
    .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
    .where(eq(sessionTable.id, sessionId));
  if (!row?.deviceSessionId) return false;
  return !row.deviceId || row.revokedAt !== null;
}

// The columns of an AccountRow, for a query that joins the user to its principal.
const ACCOUNT_COLUMNS = {
  id: userTable.id,
  roles: userTable.roles,
  extraScopes: userTable.extraScopes,
  principalId: principalTable.id,
  displayName: principalTable.displayName,
};

// The scopes an open stream's session holds now, or null when it is not live: a
// missing or expired session, a revoked device, or a user or principal that is
// not active.
async function currentSessionScopes(db: Db, sessionId: string): Promise<Scope[] | null> {
  const [row] = await db
    .select({ ...ACCOUNT_COLUMNS, scopes: sessionTable.scopes })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
    .where(
      and(
        eq(sessionTable.id, sessionId),
        accountActive,
        gt(sessionTable.expiresAt, new Date()),
        or(
          isNull(sessionTable.deviceSessionId),
          and(isNotNull(deviceSessions.id), isNull(deviceSessions.revokedAt)),
        ),
      ),
    )
    .limit(1);
  if (!row) return null;
  return principalFromUser(row, { id: sessionId, scopes: row.scopes }, null).scopes;
}

// The column holds the metadata as JSON text. Older better-auth versions encoded
// it twice, which verifyApiKey still reads. Text that does not parse throws, and
// the caller treats that as not live.
function storedMetadata(text: string | null): unknown {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  return typeof value === "string" ? JSON.parse(value) : value;
}

// The same for an API key: null for a missing, disabled or expired key, or an
// owner whose user or principal is not active.
async function currentApiKeyScopes(db: Db, keyId: string): Promise<Scope[] | null> {
  const [row] = await db
    .select({ ...ACCOUNT_COLUMNS, metadata: apikeyTable.metadata })
    .from(apikeyTable)
    .innerJoin(userTable, sql`${userTable.id} = ${apikeyTable.referenceId}::uuid`)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(
      and(
        eq(apikeyTable.id, keyId),
        accountActive,
        or(isNull(apikeyTable.enabled), eq(apikeyTable.enabled, true)),
        or(isNull(apikeyTable.expiresAt), gt(apikeyTable.expiresAt, new Date())),
      ),
    )
    .limit(1);
  if (!row) return null;
  return principalFromApiKey(row, keyId, keyScopes(storedMetadata(row.metadata)), null).scopes;
}

// One indexed read for an open SSE stream. Session id and API-key id are
// primary keys; the user and device joins are primary keys too, and the principal
// join uses the unique (issuer, subject) index. A stream stays
// open only while its credential is live and still holds every scope the stream
// opened with, because events are filtered with that first principal. Callers
// check this on the heartbeat, not per event.
export async function streamPrincipalLive(db: Db, principal: Principal): Promise<boolean> {
  if (principal.kind === "token") return tokenPrincipalLive(db, principal);
  if (principal.kind !== "user" && principal.kind !== "apikey") return false;
  const current =
    principal.kind === "user"
      ? await currentSessionScopes(db, principal.sessionId)
      : await currentApiKeyScopes(db, principal.apiKeyId);
  return current !== null && principal.scopes.every((scope) => hasScope(current, scope));
}

// A token principal stays live until its token expires, with no leeway, while
// its directory row is still the one the token mapped to and is active. Its
// scopes come from the token, which cannot change, so they are not re-read.
export async function tokenPrincipalLive(db: Db, p: TokenPrincipal, now = Date.now()): Promise<boolean> {
  if (now >= p.expiresAt.getTime()) return false;
  const [row] = await db
    .select({ id: principalTable.id })
    .from(principalTable)
    .where(
      and(
        eq(principalTable.id, p.principalId),
        eq(principalTable.issuer, p.issuer),
        eq(principalTable.subject, p.subject),
        eq(principalTable.status, "active"),
        ne(principalTable.kind, "device"),
      ),
    )
    .limit(1);
  return row !== undefined;
}

// get-session reads better-auth's user payload and would otherwise return a
// disabled account. The signed-out body is the same one a revoked device gets.
export async function sessionUserInactive(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(and(eq(sessionTable.id, sessionId), accountActive));
  return row === undefined;
}

// The value of a Bearer authorization header, matched the way better-auth's
// bearer plugin matches it, or null when the header is not one.
export function bearerValue(header: string | undefined): string | null {
  if (header === undefined || header.slice(0, 7).toLowerCase() !== "bearer ") return null;
  return header.slice(7).trim();
}

type Resolved = { principal: Principal; caller?: Caller; authError?: Problem };

// External mode. Only an access token from the configured issuer authenticates:
// cookies, session tokens and API keys are never consulted. No header is
// anonymous. Any header that does not resolve to an active principal is a
// refusal, kept in authError.
// A public route is not resolved at all: whatever it carries, nothing is
// judged or fetched. A subject with no principal is provisioned only on a
// route that needs a caller. A public route, or a path no route declares,
// writes nothing and calls no userinfo endpoint.
const mayProvision = (method: string, path: string) => {
  const auth = routeAuthFor(method, path);
  return auth !== undefined && auth.kind !== "public";
};

export type IssuerMode = { verifier: IssuerVerifier; provisioner: Provisioner | null };

async function resolveIssuerToken(
  deps: AppDeps,
  { verifier, provisioner }: IssuerMode,
  header: string | undefined,
  request: { method: string; path: string },
): Promise<Resolved> {
  const anonymous = { kind: "anonymous" } as const;
  if (header === undefined) return { principal: anonymous };
  const bearer = bearerValue(header);
  if (!bearer) return { principal: anonymous, authError: invalidToken("malformed token") };
  const result = await verifier.verify(bearer);
  if (!result.ok) {
    return {
      principal: anonymous,
      authError:
        result.error === "unavailable"
          ? dependencyUnavailable(result.retryAfterSeconds)
          : invalidToken(result.reason),
    };
  }
  const { token } = result;
  // By the configured issuer, which is a URL, so never the builtin sentinel or
  // a device issuer. A device row is refused even so.
  let row = await findPrincipalBySubject(deps.db, verifier.issuer, token.subject);
  // Only after the token passed every check above, scopes restricted to the catalog.
  if (!row && provisioner && mayProvision(request.method, request.path)) {
    const outcome = await provisioner.resolve(token, bearer);
    if (outcome.kind === "ambiguous") return { principal: anonymous, authError: principalAmbiguous() };
    if (outcome.kind === "unavailable") return { principal: anonymous, authError: userinfoUnavailable() };
    if (outcome.kind === "userinfo_refused") return { principal: anonymous, authError: userinfoRefused() };
    if (outcome.kind === "principal") row = outcome.row;
  }
  // Whatever found or made the row, the same checks apply.
  if (!row || row.kind === "device" || row.issuer !== verifier.issuer || row.subject !== token.subject) {
    return { principal: anonymous, authError: principalNotProvisioned() };
  }
  if (row.status !== "active") return { principal: anonymous, authError: principalDisabled() };
  const driverProfileId = await deps.driverProfileIdFor(row.id);
  return {
    principal: {
      kind: "token",
      principalId: row.id,
      label: token.subject === token.clientId ? "service" : "user",
      issuer: token.issuer,
      subject: token.subject,
      clientId: token.clientId,
      displayName: row.displayName,
      scopes: token.scopes,
      ...(driverProfileId ? { driverProfileId } : {}),
      expiresAt: token.expiresAt,
    },
    caller: { username: row.username, expiresAt: token.expiresAt },
  };
}

// What may be logged about a failed resolution: the database's error code, else
// the error's name. A query error's message, parameters and detail can hold the
// token's sub.
export function errorCodeOrName(err: unknown): string {
  if (!(err instanceof Error)) return "unknown error";
  // A query error wraps the driver's, which carries the code.
  const source = err.cause instanceof Error ? err.cause : err;
  const { code } = source as { code?: unknown };
  return typeof code === "string" ? code : source.name;
}

// issuer is set in external mode, and null in built-in mode.
export function resolvePrincipal(deps: AppDeps, issuer: IssuerMode | null) {
  // From the configured resource, never from the request.
  const resourceMetadata = issuer ? resourceMetadataUrl(deps.config.apiResource) : undefined;
  return createMiddleware<PrincipalEnv>(async (c, next) => {
    c.set("scopePrefix", deps.config.scopePrefix);
    if (issuer) {
      c.set("resourceMetadata", resourceMetadata);
      if (routeAuthFor(c.req.method, c.req.path)?.kind === "public") {
        c.set("principal", { kind: "anonymous" });
        return next();
      }
      let resolved: Resolved;
      try {
        resolved = await resolveIssuerToken(deps, issuer, c.req.header("authorization"), {
          method: c.req.method,
          path: c.req.path,
        });
      } catch (err) {
        // Fails closed: a route that needs a caller answers 500, never anonymous.
        console.error(`credential resolution failed: ${errorCodeOrName(err)}`);
        resolved = { principal: { kind: "anonymous" }, authError: internalError() };
      }
      c.set("principal", resolved.principal);
      if (resolved.caller) c.set("caller", resolved.caller);
      if (resolved.authError) c.set("authError", resolved.authError);
      return next();
    }
    const header = c.req.header("authorization") ?? "";
    let principal: Principal = { kind: "anonymous" };
    let caller: Caller | undefined;
    // Built-in mode trusts no issuer yet. A JWS is refused here and never reaches
    // better-auth, whose own bearer values are never three-part.
    const bearer = bearerValue(header);
    if (bearer !== null && looksLikeJws(bearer)) {
      c.set("principal", principal);
      c.set("authError", invalidToken("wrong issuer"));
      return next();
    }
    try {
      if (header.startsWith("Bearer olld_")) {
        const verified = await deps.auth.api.verifyApiKey({ body: { key: header.slice(7) } });
        if (verified.valid && verified.key) {
          const account = await findActiveAccount(deps.db, verified.key.referenceId);
          if (account) {
            const narrowed = keyScopes(verified.key.metadata);
            caller = { username: account.username, expiresAt: verified.key.expiresAt };
            principal = principalFromApiKey(
              account,
              verified.key.id,
              narrowed,
              await deps.driverProfileIdFor(account.principalId),
            );
          }
        }
      } else {
        const s = await deps.auth.api.getSession({ headers: c.req.raw.headers });
        if (s) {
          // No row unless the user and its principal are both active.
          const [row] = await deps.db
            .select({
              ...ACCOUNT_COLUMNS,
              username: userTable.username,
              scopes: sessionTable.scopes,
              // The row, so an expiry getSession has just extended is the one reported.
              expiresAt: sessionTable.expiresAt,
              deviceSessionId: sessionTable.deviceSessionId,
              deviceId: deviceSessions.id,
              revokedAt: deviceSessions.revokedAt,
            })
            .from(sessionTable)
            .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
            .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
            .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
            .where(and(eq(sessionTable.id, s.session.id), accountActive));
          const deviceRevoked = !!row?.deviceSessionId && (!row.deviceId || row.revokedAt !== null);
          if (row && !deviceRevoked) {
            caller = { username: row.username, expiresAt: row.expiresAt };
            principal = principalFromUser(
              row,
              // Read from the row, not from the session better-auth returned.
              { id: s.session.id, scopes: row.scopes },
              await deps.driverProfileIdFor(row.principalId),
            );
          }
        }
      }
    } catch (err) {
      // The code only: a query error carries its parameters.
      console.error(`credential resolution failed: ${errorCodeOrName(err)}`);
      principal = { kind: "anonymous" };
      caller = undefined;
    }
    c.set("principal", principal);
    if (caller) c.set("caller", caller);
    return next();
  });
}

// What a route that needs a caller answers when there is none: the refusal of
// the credential presented, or 401 when none was.
export function signInRequired(c: { get(key: "authError"): Problem | undefined }): Problem {
  return c.get("authError") ?? unauthenticated("Sign in required");
}

export const requireUser = () =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous" || p.kind === "device") throw signInRequired(c);
    return next();
  });

// scope is what the route needs. alsoAccepted is the route's declaration of
// other scopes that also admit a caller, such as the :self form of a scope; the
// handler of such a route limits what the caller reaches. A refusal names both.
export const requireScope = (scope: Scope, ...alsoAccepted: Scope[]) =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous" || p.kind === "device") throw signInRequired(c);
    if (![scope, ...alsoAccepted].some((accepted) => covers(p.scopes, accepted))) {
      throw insufficientScope(scope, c.get("scopePrefix"), alsoAccepted);
    }
    return next();
  });
