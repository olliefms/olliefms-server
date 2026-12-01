import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Tx } from "../../db/client.js";
import type { PrincipalStatus } from "../../db/schema/index.js";
import type { Caller, PrincipalEnv, UserPrincipal } from "./principal.js";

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
  // next would leave no active owner where there was one.
  standing(
    tx: Tx,
    user: { id: string; status: string },
    principalStatus: PrincipalStatus,
    next: PrincipalStatus,
  ): Promise<{ owner: boolean; lastActiveOwner: boolean }>;
  // Whether any owner is active now, the user and its principal both. The
  // caller holds the owner lock.
  activeOwnerExists(tx: Tx): Promise<boolean>;
};

// A route the module forwards to its own handler under /v1/auth/*.
export type ForwardedRoute = { method: string; sub: string; access: string };

export type BuiltinAccounts = {
  owners: OwnerGuard;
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
  forwardedRoutes: readonly ForwardedRoute[];
  // Response headers CORS exposes in built-in mode only.
  exposeHeaders: readonly string[];
  capabilities: readonly string[];
};
