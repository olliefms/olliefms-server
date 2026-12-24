// The only core module the built-in identity provider (src/idp) imports. It
// names exactly what the module needs from the core: the principal directory
// for built-in accounts, the read-only scope catalog, the route and caller
// guards, the credential policies, and signing a built-in account out. Nothing
// here exposes a role: the core has none. The boundary test (test/unit/
// boundary.test.ts) refuses any other import of the core from src/idp.

// Demos made for visitors, whose sign-in pages have buttons in place of a password.
export {
  demoKind,
  enterVisit,
  startVisit,
  type VisitorAccounts,
  visitAt,
} from "../../demo/visitors.js";
// What a company shows before anyone signs in, for the sign-in pages.
export { lastShownBrand, type PublicBrand, publicBrand, shownBrand } from "../../email/brand.js";
export { type SecretBox, secretBox } from "../../modules/secrets.js";
export {
  type AccountView,
  assertCanChangeAccount,
  assertCanManageServiceAccount,
  assertCanRegisterFirstParty,
  assertNotSelf,
  presentAccount,
} from "../../policy/accounts.js";
export { classifyRoute, declareRoute } from "../../policy/credentials.js";
export {
  assertCanChangeUserCredentials,
  assertCanReadUser,
  assertCanWriteUser,
} from "../../policy/users.js";
export { advertisedScopeNames, supportedScopeNames } from "../../system/scopeList.js";
export { inDefaultTenant, requireTenantId } from "../../tenancy/context.js";
export { demoNow } from "../../tenancy/service.js";
// Each tenant's addresses (docs/operations/tenancy.md, "Addresses and sign-in").
export {
  addressKeyOf,
  BASE_URL_PLACEHOLDER,
  onTenantGone,
  TENANT_PLACEHOLDER,
  tenantAddressKey,
  tenantConfig,
  tenantSlug,
} from "../../tenancy/urls.js";
export {
  requestClientNetwork,
  type TrustedProxies,
  trustedProxySet,
} from "../http/clientAddress.js";
export type { LimitClass } from "../http/limiter.js";
export { assertStillHolds, withEntitlement } from "./authority.js";
export type { BuiltinAccounts, ConnectedProgram, LimitedRoute, OwnerGuard } from "./builtin.js";
export { revokeUserCredentials } from "./builtinAccount.js";
export {
  BUILTIN_ISSUER,
  builtinPrincipalOf,
  createBuiltinPrincipal,
  createServicePrincipal,
  findPrincipalBySubject,
  type PrincipalRecord,
  retireServicePrincipal,
  setStatus,
} from "./directory.js";
export { isRealEmail, isReservedEmail } from "./email.js";
export type { IssuerAlgorithm } from "./issuerConfig.js";
export { fromWire, toWire } from "./prefix.js";
export { type Caller, type PrincipalEnv, requireCaller, requireScope } from "./principal.js";
export { describeRevoked, NOTHING_REVOKED, type RevokedCounts } from "./revokeUser.js";
export {
  ALL_SCOPES,
  allScopes,
  covers,
  hasScope,
  isScope,
  moduleScopeEntries,
  SCOPE,
  SCOPE_CATALOG,
  type Scope,
  scopeDef,
} from "./scopes.js";
export { endPushSubscriptions } from "./signedOut.js";
