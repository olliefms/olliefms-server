import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Tx } from "../../db/client.js";
import type { PrincipalStatus } from "../../db/schema/index.js";
import type { LimitClass } from "../http/limiter.js";
import type { IssuerAlgorithm } from "./issuerConfig.js";
import type { Caller, PrincipalEnv, UserPrincipal } from "./principal.js";
import type { Scope } from "./scopes.js";

// What the core asks of the built-in identity provider (src/idp). It exists in
// built-in mode only (OIDC_ISSUER unset), where a composition root loads the
// module with a dynamic import and hands this to the app and the CLI. The core
// never imports src/idp, and never sees a role: an owner is a boolean here.

// Owner protection. Roles live in the IdP, so only it can tell an owner apart.
export type OwnerGuard = {
  // The transaction lock every change that can create the first owner or
  // remove an active one takes first, before any row lock.
  lockOwners(tx: Tx): Promise<void>;
  // After the user row and the principal row are locked. owner: the user holds
  // the owner role, active or not. lastActiveOwner: setting the principal to
  // next would leave no active owner where there was one. entitled: every
  // scope the account's roles and extra scopes give, read from the locked
  // row, which a caller changing it must cover (src/policy/accounts.ts).
  standing(
    tx: Tx,
    user: { id: string; status: string },
    principalStatus: PrincipalStatus,
    next: PrincipalStatus,
  ): Promise<{ owner: boolean; lastActiveOwner: boolean; entitled: readonly Scope[] }>;
  // Whether any owner is active now, the user and its principal both. The
  // caller holds the owner lock.
  activeOwnerExists(tx: Tx): Promise<boolean>;
  // A built-in service principal's client (subject: the client id): its
  // registered scopes as wire names, enabled or not, and whether it is
  // enabled. Null when that client is not a service account. Read after the
  // principal row, without a lock: the scopes never change, and every
  // service-account change takes the owner lock first.
  serviceClient(tx: Tx, clientId: string): Promise<{ scopes: readonly string[]; enabled: boolean } | null>;
};

// A route the module forwards to its own handler under /v1/auth/*.
export type ForwardedRoute = { method: string; sub: string; access: string };

// The built-in issuer, as the core trusts it: through IssuerVerifier like an
// external one, with its published keys read in process instead of fetched.
export type BuiltinIssuer = {
  // IDP_ISSUER, which every token it signs carries as iss.
  issuer: string;
  algorithms: IssuerAlgorithm[];
  // Its published public keys (JWKs). The core keeps them and reads again on an
  // unknown kid (LocalJwks).
  loadKeys(): Promise<unknown[]>;
};

export type BuiltinAccounts = {
  owners: OwnerGuard;
  issuer: BuiltinIssuer;
  // What a principal is entitled to now, for a write that administers
  // accounts or creates something durable (src/core/auth/authority.ts): null
  // when it is not active or the module does not know it. First in the
  // caller's read-committed transaction: it takes the owner lock, then share
  // locks the principal's user row and its own, so no change of roles, extra
  // scopes or status commits under the caller's write. A person's entitlement
  // is its roles' and extra scopes'; a service principal's is its enabled
  // client's registered scopes.
  entitlement(tx: Tx, principalId: string): Promise<readonly Scope[] | null>;
  // Before the app serves: the module's own checks (its signing key). Boot fails
  // when it rejects.
  prepare(): Promise<void>;
  // A built-in session in the request, as a user principal, or null when there
  // is none or its account is not active.
  resolveSession(
    headers: Headers,
    driverProfileIdFor: (principalId: string) => Promise<string | null>,
  ): Promise<{ principal: UserPrincipal; caller: Caller } | null>;
  // An open stream's session is still live and holds every scope it opened with.
  sessionLive(principal: UserPrincipal): Promise<boolean>;
  // The request carries a session whose account is not active. The credential
  // routes tell such a caller so (403) instead of asking it to sign in.
  inactiveSession(headers: Headers): Promise<boolean>;
  // Mounted where the app mounted them before the module was split out, so the
  // OpenAPI document keeps its order: sign-in after the principal resolver,
  // the account routes after the system routes.
  mountSignIn(app: OpenAPIHono<PrincipalEnv>): void;
  mountAccountRoutes(app: OpenAPIHono<PrincipalEnv>): void;
  // The authorization server's routes under /idp and its RFC 8414 discovery
  // path. Outside /v1: no body limit, resolver or credential guard applies.
  mountAuthorizationServer(app: OpenAPIHono<PrincipalEnv>): void;
  // Paths outside /v1 that CORS covers in built-in mode, with the same origins.
  corsPaths: readonly string[];
  // Routes of the module's that the app's per-network limiter guards, before
  // the module reads the body: dynamic client registration, when it is on.
  // A request of another media type than accepts spends no token: the route
  // refuses it anyway.
  limitedRoutes: readonly { method: "POST"; path: string; limitClass: LimitClass; accepts?: string }[];
  forwardedRoutes: readonly ForwardedRoute[];
  // Response headers CORS exposes in built-in mode only.
  exposeHeaders: readonly string[];
  capabilities: readonly string[];
};
