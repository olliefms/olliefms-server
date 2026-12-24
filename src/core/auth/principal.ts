import { and, eq, ne } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { Db } from "../../db/client.js";
import { principal as principalTable } from "../../db/schema/index.js";
import { resourceMetadataUrl } from "../../http/challenges.js";
import {
  dependencyUnavailable,
  insufficientScope,
  internalError,
  invalidToken,
  type Problem,
  principalAmbiguous,
  principalDisabled,
  principalNotProvisioned,
  tabletFeatureOff,
  unauthenticated,
  userinfoRefused,
  userinfoUnavailable,
} from "../../http/problems.js";
import { routeAuthFor } from "../../policy/credentials.js";
import { inDefaultTenant } from "../../tenancy/context.js";
import type { AppDeps } from "../http/deps.js";
import { featuresGiving, type TabletSettings } from "./deviceScopes.js";
import { DEVICE_TOKEN_PREFIX, deviceCredentialLive, resolveDeviceToken } from "./devices.js";
import { BUILTIN_ISSUER, findPrincipalBySubject, noteSeen } from "./directory.js";
import type { TokenVerifier } from "./issuer.js";
import type { Provisioner } from "./provisioning.js";
import { covers, type Scope, scopesHere } from "./scopes.js";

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
  // The token's iat; an external issuer may leave it out.
  issuedAt?: Date;
  // Built-in mode: the sign-in the token came from, which may have ended since.
  sessionId?: string;
  expiresAt: Date;
};
// An olldv_ bearer from a device unlock. principalId is the device's principal,
// whose id is the device id. scopes are the ones the company's choices for its
// tablets give it now (tablet, src/core/auth/deviceScopes.ts). truckId is what "own" means for it. credentialId and expiresAt are
// the bearer's, for the stream re-check and its end. It is not a person: routes
// about accounts, credentials and principals refuse it whatever it holds.
export type DevicePrincipal = {
  kind: "device";
  principalId: string;
  label: "device";
  deviceId: string;
  credentialId: string;
  truckId: string;
  displayName: string;
  tablet: TabletSettings;
  scopes: Scope[];
  expiresAt: Date;
};
// kind is the credential presented: an access token or a device bearer. A
// session is never a /v1 credential, in either mode. principalId is who the
// caller is, and what events, idempotency keys and domain rows record. scopes
// is what the caller holds now.
export type Principal = TokenPrincipal | DevicePrincipal | { kind: "anonymous" };

// What /v1/me reports about a signed-in caller besides the principal. expiresAt is
// that of the access token or device bearer presented.
export type Caller = { username: string | null; expiresAt: Date };

// Every kind that is signed in and holds scopes.
export type SignedIn = Exclude<Principal, { kind: "anonymous" }>;
export const isSignedIn = (p: Principal): p is SignedIn => p.kind !== "anonymous";

// The OAuth client whose access token acts, for the record of a change: which
// program it was. Null for a device, which has none.
export const clientIdOf = (p: SignedIn): string | null => (p.kind === "token" ? p.clientId : null);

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
    // The company is a demo made for a visitor (src/app.ts).
    visitorDemo?: true;
  };
};

// One indexed read for an open SSE stream. A stream stays open only while its
// credential is live and still holds every scope the stream opened with,
// because events are filtered with that first principal. Callers check this on
// the heartbeat, not per event. A device's scopes follow the company's
// choices, so they are read again with its credential, device and principal.
export async function streamPrincipalLive(deps: Pick<AppDeps, "db">, principal: Principal): Promise<boolean> {
  if (principal.kind === "token") return tokenPrincipalLive(deps.db, principal);
  if (principal.kind === "device") return deviceCredentialLive(deps.db, principal);
  return false;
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

// The value of a Bearer authorization header (the scheme in any case), or null
// when the header is not one.
export function bearerValue(header: string | undefined): string | null {
  if (header === undefined || header.slice(0, 7).toLowerCase() !== "bearer ") return null;
  return header.slice(7).trim();
}

// lastSeenAt is the principal row's, set whenever principal is signed in.
type Resolved = {
  principal: Principal;
  caller?: Caller;
  lastSeenAt?: Date | null;
  authError?: Problem;
};

// Either mode. An olldv_ bearer is a device's and nothing else's: it never
// reaches an issuer's verifier.
const isDeviceBearer = (bearer: string): boolean => bearer.startsWith(DEVICE_TOKEN_PREFIX);

async function resolveDeviceBearer(db: Db, bearer: string): Promise<Resolved> {
  const row = await resolveDeviceToken(db, bearer);
  if (!row) return { principal: { kind: "anonymous" }, authError: invalidToken("invalid token") };
  return {
    principal: {
      kind: "device",
      principalId: row.deviceId,
      label: "device",
      deviceId: row.deviceId,
      credentialId: row.credentialId,
      truckId: row.truckId,
      displayName: row.displayName,
      tablet: row.tablet,
      scopes: row.scopes,
      expiresAt: row.expiresAt,
    },
    caller: { username: null, expiresAt: row.expiresAt },
    lastSeenAt: row.lastSeenAt,
  };
}

// External mode. Only an access token from the configured issuer authenticates:
// cookies and session tokens are never consulted. No header is
// anonymous. Any header that does not resolve to an active principal is a
// refusal, kept in authError.
// A public route is not resolved at all: whatever it carries, nothing is
// judged or fetched. A subject with no principal is provisioned only on a
// route that needs a caller. A public route, or a path no route declares,
// provisions nobody and calls no userinfo endpoint.
const mayProvision = (method: string, path: string) => {
  const auth = routeAuthFor(method, path);
  return auth !== undefined && auth.kind !== "public";
};

export type IssuerMode = { verifier: TokenVerifier; provisioner: Provisioner | null };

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
  // Before anything reads them: a scope that does not count here provisions
  // nobody either.
  const token = { ...result.token, scopes: scopesHere(result.token.scopes, inDefaultTenant()) };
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
      ...(token.issuedAt ? { issuedAt: token.issuedAt } : {}),
      expiresAt: token.expiresAt,
    },
    caller: { username: row.username, expiresAt: token.expiresAt },
    lastSeenAt: row.lastSeenAt,
  };
}

// Built-in mode: an access token from the built-in identity provider, through
// the same verifier rules as an external issuer's, and nothing else. No header
// is anonymous; any other header that does not resolve to an active principal
// is a refusal, kept in authError, as in external mode: a session token, an
// olld_ value or a header that is not Bearer is a malformed token. Its
// principal is stored under the builtin marker, never under IDP_ISSUER, so the
// issuer it was verified for maps to that marker here. Nothing is ever
// provisioned: every built-in account already has its principal.
async function resolveBuiltinToken(
  deps: AppDeps,
  verifier: TokenVerifier,
  header: string | undefined,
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
  const row = await findPrincipalBySubject(deps.db, BUILTIN_ISSUER, token.subject);
  if (!row || row.kind === "device" || row.issuer !== BUILTIN_ISSUER || row.subject !== token.subject) {
    return { principal: anonymous, authError: principalNotProvisioned() };
  }
  if (row.status !== "active") return { principal: anonymous, authError: principalDisabled() };
  const driverProfileId = await deps.driverProfileIdFor(row.id);
  return {
    principal: {
      kind: "token",
      principalId: row.id,
      label: token.subject === token.clientId ? "service" : "user",
      // The stored form, which the stream re-check matches against the row.
      issuer: BUILTIN_ISSUER,
      subject: token.subject,
      clientId: token.clientId,
      displayName: row.displayName,
      scopes: scopesHere(token.scopes, inDefaultTenant()),
      ...(driverProfileId ? { driverProfileId } : {}),
      ...(token.issuedAt ? { issuedAt: token.issuedAt } : {}),
      ...(token.sessionId ? { sessionId: token.sessionId } : {}),
      expiresAt: token.expiresAt,
    },
    caller: { username: row.username, expiresAt: token.expiresAt },
    lastSeenAt: row.lastSeenAt,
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

// issuer is set in external mode. builtinVerifier is set in built-in mode: the
// built-in identity provider's tokens. Either way, only the Authorization
// header is read: cookies never are.
export function resolvePrincipal(
  deps: AppDeps,
  issuer: IssuerMode | null,
  builtinVerifier: TokenVerifier | null = null,
) {
  if (!issuer && !builtinVerifier) throw new Error("an issuer or the built-in verifier is required");
  // From the configured resource, never from the request. Both modes have an
  // authorization server to name.
  // Read per request: each tenant has its own resource (src/tenancy/urls.ts).
  return createMiddleware<PrincipalEnv>(async (c, next) => {
    c.set("scopePrefix", deps.config.scopePrefix);
    c.set("resourceMetadata", resourceMetadataUrl(deps.config.apiResource));
    // A public route is not resolved at all: whatever it carries, nothing is
    // judged or fetched.
    if (routeAuthFor(c.req.method, c.req.path)?.kind === "public") {
      c.set("principal", { kind: "anonymous" });
      return next();
    }
    let resolved: Resolved;
    try {
      const header = c.req.header("authorization");
      const bearer = bearerValue(header);
      if (bearer !== null && isDeviceBearer(bearer)) resolved = await resolveDeviceBearer(deps.db, bearer);
      else if (issuer) {
        resolved = await resolveIssuerToken(deps, issuer, header, { method: c.req.method, path: c.req.path });
      } else resolved = await resolveBuiltinToken(deps, builtinVerifier as TokenVerifier, header);
    } catch (err) {
      // Fails closed: a route that needs a caller answers 500, never anonymous.
      console.error(`credential resolution failed: ${errorCodeOrName(err)}`);
      resolved = { principal: { kind: "anonymous" }, authError: internalError() };
    }
    const { principal, lastSeenAt = null } = resolved;
    if (isSignedIn(principal)) {
      // Bookkeeping only: a failure to write it never refuses the request.
      await noteSeen(deps.db, { principalId: principal.principalId, lastSeenAt }).catch((err: unknown) => {
        const code = errorCodeOrName(err);
        // Another request wrote it first, where the database defaults to
        // repeatable read (serialization_failure).
        if (code !== "40001") console.error(`last_seen_at was not recorded: ${code}`);
      });
    }
    c.set("principal", principal);
    if (resolved.caller) c.set("caller", resolved.caller);
    if (resolved.authError) c.set("authError", resolved.authError);
    return next();
  });
}

// What a route that needs a caller answers when there is none: the refusal of
// the credential presented, or 401 when none was.
export function signInRequired(c: { get(key: "authError"): Problem | undefined }): Problem {
  return c.get("authError") ?? unauthenticated("Sign in required");
}

// Any signed-in caller: an access token or a device.
export const requireCaller = () =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous") throw signInRequired(c);
    return next();
  });

// The refusal of a caller without the scope: for a truck's tablet, that its
// company switched the feature off, where one of the features would give it.
export function scopeMissing(
  p: SignedIn,
  scope: Scope,
  prefix: string,
  alsoAccepted: readonly Scope[] = [],
): Problem {
  const features = p.kind === "device" ? featuresGiving([scope, ...alsoAccepted]) : [];
  return features.length ? tabletFeatureOff(features) : insufficientScope(scope, prefix, alsoAccepted);
}

// scope is what the route needs. alsoAccepted is the route's declaration of
// other scopes that also admit a caller, such as the :self form of a scope; the
// handler of such a route limits what the caller reaches. A refusal names both.
export const requireScope = (scope: Scope, ...alsoAccepted: Scope[]) =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous") throw signInRequired(c);
    if (![scope, ...alsoAccepted].some((accepted) => covers(p.scopes, accepted))) {
      throw scopeMissing(p, scope, c.get("scopePrefix"), alsoAccepted);
    }
    return next();
  });
