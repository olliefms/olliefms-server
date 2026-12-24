import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Db, Tx } from "../../db/client.js";
import type { PrincipalStatus } from "../../db/schema/index.js";
import type { VisitorAccounts } from "../../demo/visitors.js";
import type { LimitClass } from "../http/limiter.js";
import type { IssuerAlgorithm } from "./issuerConfig.js";
import type { PrincipalEnv } from "./principal.js";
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

// The built-in issuer, as the core trusts it: through IssuerVerifier like an
// external one, with its published keys read in process instead of fetched.
export type BuiltinIssuer = {
  // IDP_ISSUER (or the tenant's base URL followed by /idp), which every token
  // it signs carries as iss.
  issuer: string;
  algorithms: IssuerAlgorithm[];
  // Its published public keys (JWKs). The core keeps them and reads again on an
  // unknown kid (LocalJwks).
  loadKeys(): Promise<unknown[]>;
};

// A route the per-network limiter guards (docs/design/rate-limiter.md),
// matched by the router exactly as its handler is, HEAD through GET.
export type LimitedRoute = {
  method: "GET" | "POST";
  path: string;
  limitClass: LimitClass;
  // Default: every request spends. False: the request passes uncharged. Only
  // for requests the handler refuses first, cheaply, before any work.
  spends?: (req: Request) => boolean;
  // A second bucket, checked (never spent) before the request and charged once
  // after a response that failed(res) says is a failure. failed is handed a
  // clone it may read.
  failure?: { limitClass: LimitClass; failed: (res: Response) => Promise<boolean> };
  // The 429 body. The core sets status 429, Retry-After and Cache-Control:
  // no-store on it. Default: {"error":"temporarily_unavailable"} as JSON.
  refusal?: (retryAfterSeconds: number) => Response;
};

export type OwnerInvite = {
  username: string;
  displayName?: string;
  email?: string;
  ttlSeconds: number;
};
export type OwnerInvited = {
  userId: string;
  // False: the account was there already and only the link is new.
  created: boolean;
  link: { linkId: string; url: string; purpose: string; expiresAt: Date };
};

// A program people or the company itself connected. `site` is the host of the
// address that identifies it, for one that has such an address: its name is only
// what somebody typed.
export type ConnectedProgram = {
  kind: "interactive" | "service" | "dynamic" | "metadata";
  site: string | null;
  lastUsedAt: Date;
};

export type BuiltinAccounts = {
  // The accounts of a demo made for a visitor (src/demo/visitors.ts).
  visitorAccounts: VisitorAccounts;
  owners: OwnerGuard;
  // Read per request: each tenant's built-in identity provider is its own
  // issuer (docs/operations/tenancy.md, "Addresses and sign-in").
  issuer: BuiltinIssuer;
  // Once per tenant and process, on the tenant's first request, inside it:
  // readies the tenant's own identity provider (its signing key, made when it
  // has none). Its failure fails that request, and the next one tries again.
  prepareTenant?(): Promise<void>;
  // The first owner of the current tenant, made or invited again, with the
  // one-time link that sets the account up (src/idp/ownerInvitation.ts). In the
  // caller's read-committed transaction, whose connection is the tenant's too.
  // Refused (a CliError) once an owner's account has been set up.
  inviteOwner(tx: Tx, input: OwnerInvite): Promise<OwnerInvited>;
  // The email addresses of the current tenant's active owners, placeholders left
  // out: whom the server writes to about the company itself.
  ownerAddresses(db: Pick<Db, "select">): Promise<string[]>;
  // What a principal is entitled to now, for a write that administers
  // accounts or creates something durable (src/core/auth/authority.ts): null
  // when it is not active or the module does not know it. First in the
  // caller's read-committed transaction: it takes the owner lock, then share
  // locks the principal's user row and its own, so no change of roles, extra
  // scopes or status commits under the caller's write. A person's entitlement
  // is its roles' and extra scopes'; a service principal's is its enabled
  // client's registered scopes.
  entitlement(tx: Tx, principalId: string): Promise<readonly Scope[] | null>;
  // The names to show for the programs with these client ids, in the current
  // tenant (src/events/names.ts). A name a program chose for itself comes with
  // what tells it from another's. One that is not known is left out.
  clientNames(clientIds: readonly string[]): Promise<ReadonlyMap<string, string>>;
  // The programs that have been used in the current tenant, the last used first,
  // without our own apps.
  connectedPrograms(tx: Pick<Tx, "select">, limit: number): Promise<ConnectedProgram[]>;
  // Before the app serves: the module's own checks (its signing key). Boot fails
  // when it rejects.
  prepare(): Promise<void>;
  // The account routes (a user's credentials, the admin API's users and
  // clients), mounted after the system routes so the OpenAPI document keeps
  // its order.
  mountAccountRoutes(app: OpenAPIHono<PrincipalEnv>): void;
  // The authorization server's routes under /idp and its RFC 8414 discovery
  // path. Outside /v1: no body limit, resolver or credential guard applies.
  mountAuthorizationServer(app: OpenAPIHono<PrincipalEnv>): void;
  // Paths outside /v1 that CORS covers in built-in mode, with the same origins.
  corsPaths: readonly string[];
  // Routes of the module's that the app's per-network limiter guards, before
  // the module reads the body (mountRateLimits in src/app.ts).
  limitedRoutes: readonly LimitedRoute[];
  capabilities: readonly string[];
};
