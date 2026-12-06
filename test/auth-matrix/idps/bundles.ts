// The scopes every real issuer's fixture is configured with, derived from the
// catalog and the built-in bundles at test time so that no fixture can drift
// from them. Wire names carry the default prefix.
import { DEFAULT_SCOPE_PREFIX, toWire } from "../../../src/core/auth/prefix.js";
import { ALL_SCOPES, SCOPE, SCOPE_CATALOG, type Scope } from "../../../src/core/auth/scopes.js";
import { roleScopes } from "../../../src/idp/roles.js";
import type { MatrixService } from "../fixture.js";

export const PREFIX = DEFAULT_SCOPE_PREFIX;
export const wire = (scope: Scope) => toWire(scope, PREFIX);

// The roles an issuer grants bundles to, as plan §4.3 recommends.
export const ROLES = ["owner", "fleet_manager", "dispatcher", "billing", "safety", "driver"] as const;
export type Role = (typeof ROLES)[number];

export const bundle = (role: Role): Scope[] => roleScopes(role);
export const wireBundle = (role: Role): string[] => bundle(role).map(wire);

// Every scope an issuer offers: the catalog without deferred and retired names.
export const OFFERED: Scope[] = ALL_SCOPES.filter(
  (s) => !SCOPE_CATALOG[s].backlog && !SCOPE_CATALOG[s].retired,
);
export const ALL_WIRE: string[] = OFFERED.map(wire);

// Each integration's registered list, as an operator would choose it.
export const SERVICE_SCOPES: Record<MatrixService, Scope[]> = {
  "svc-reports": [SCOPE.eventsRead],
  "svc-admin": [SCOPE.usersRead],
};
export const serviceWire = (client: MatrixService) => SERVICE_SCOPES[client].map(wire);

// Scopes an issuer may also grant that the server must ignore: a bare name and
// another API's.
export const FOREIGN = ["trips:read", "otherapi:trips:read"];
// What a client signing a person in asks for besides the API's scopes.
export const OPENID = ["openid", "profile", "email"];

// The roles whose bundle holds a scope.
export const rolesHolding = (scope: Scope): Role[] => ROLES.filter((role) => bundle(role).includes(scope));
