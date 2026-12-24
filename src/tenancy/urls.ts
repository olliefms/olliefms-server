import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { currentTenantId, DEFAULT_TENANT_ID, DEFAULT_TENANT_SLUG } from "./context.js";

// Where a tenant is reached (decision T18, docs/operations/tenancy.md "Addresses
// and sign-in"). A tenant's base URL, when it has one, stands in for
// PUBLIC_BASE_URL: its API resource (token audience), its passkey RP ID, and
// its built-in identity provider's issuer (<base URL>/idp) all follow from it.
// A tenant with none (the default tenant, normally) uses the environment's.
//
// Read synchronously on every request, so each process keeps a map from tenant
// to base URL and slug, filled by whatever enters a tenant: the tenant
// middleware, the job runner, the CLI and the operator's API. A non-default tenant this process has not entered
// through one of them has no known address, and reading it throws rather than
// fall back to another tenant's.

type Known = { slug: string; baseUrl: string | null };
const known = new Map<string, Known>();

export function noteTenant(tenant: { id: string; slug: string; baseUrl: string | null }): void {
  known.set(tenant.id, { slug: tenant.slug, baseUrl: tenant.baseUrl });
}

// What each process keeps per tenant is dropped again for one that is gone, so
// that demos made and deleted all day do not pile up (forgetGoneTenants,
// src/tenancy/gone.ts). An owner of such a cache says here how.
type Forget = (tenant: { id: string; baseUrl: string | null }) => void;
const forgetters = new Set<Forget>();
export const onTenantGone = (forget: Forget): void => {
  forgetters.add(forget);
};
export const knownTenantIds = (): string[] => [...known.keys()];
export function forgetTenant(id: string): void {
  const baseUrl = known.get(id)?.baseUrl ?? null;
  for (const forget of forgetters) forget({ id, baseUrl });
  known.delete(id);
}

// Before entering a tenant from outside a request (a job, a command): learn
// its base URL if this process doesn't know it yet.
export async function learnTenantAddress(db: Db, tenantId: string): Promise<void> {
  if (known.has(tenantId)) return;
  const { findTenant } = await import("./store.js");
  const row = await findTenant(db, tenantId);
  known.set(tenantId, { slug: row?.slug ?? "", baseUrl: row?.baseUrl ?? null });
}

function knownTenant(id: string): Known {
  const tenant = known.get(id);
  if (tenant === undefined) throw new Error("tenant address unknown in this process");
  return tenant;
}

// The current tenant's base URL, or null for the environment's.
export function tenantBaseUrl(): string | null {
  const id = currentTenantId();
  if (id === undefined || id === DEFAULT_TENANT_ID) return known.get(DEFAULT_TENANT_ID)?.baseUrl ?? null;
  return knownTenant(id).baseUrl;
}

// The current tenant's slug.
export function tenantSlug(): string {
  const id = currentTenantId();
  return id === undefined || id === DEFAULT_TENANT_ID ? DEFAULT_TENANT_SLUG : knownTenant(id).slug;
}

// Where a setting shared by every tenant names the one it is read for: an app's
// address in CORS_ORIGINS or IDP_TENANT_CLIENTS_FILE.
export const TENANT_PLACEHOLDER = "{tenant}";
export const BASE_URL_PLACEHOLDER = "{base_url}";

// OFFICE_APP_URL or DRIVER_APP_URL as the current tenant's people open it. The
// default tenant has no slug anyone chose, so an address that needs one is not its.
function appHere(address: string | null, publicBaseUrl: string): string | null {
  if (!address) return null;
  const id = currentTenantId();
  if (address.includes(TENANT_PLACEHOLDER) && (id === undefined || id === DEFAULT_TENANT_ID)) return null;
  return address
    .replace(BASE_URL_PLACEHOLDER, publicBaseUrl.replace(/\/$/, ""))
    .replaceAll(TENANT_PLACEHOLDER, tenantSlug());
}

// The browser origins the current tenant's apps are on: an entry with
// {tenant} is this tenant's address only, never another's.
function originsHere(origins: string[]): string[] {
  if (!origins.some((origin) => origin.includes(TENANT_PLACEHOLDER))) return origins;
  const slug = tenantSlug();
  return origins.map((origin) => origin.replace(TENANT_PLACEHOLDER, slug));
}

type Derived = Pick<Config, "publicBaseUrl" | "apiResource" | "rpId" | "idp">;
const TENANT_FIELDS = new Set<string>(["publicBaseUrl", "apiResource", "rpId", "idp"]);

// The fields a base URL changes, kept per base URL.
const derivedCache = new WeakMap<object, Map<string, Derived>>();
function derived(config: Config, baseUrl: string): Derived {
  let byUrl = derivedCache.get(config);
  if (!byUrl) {
    const made = new Map<string, Derived>();
    byUrl = made;
    derivedCache.set(config, made);
    onTenantGone((t) => t.baseUrl && made.delete(t.baseUrl));
  }
  let d = byUrl.get(baseUrl);
  if (!d) {
    const url = new URL(baseUrl);
    d = {
      publicBaseUrl: baseUrl.replace(/\/$/, ""),
      // An external issuer's tokens name the instance's resource (OIDC_AUDIENCE
      // checks it once, at boot), so only the built-in one's follow the tenant.
      apiResource: config.idp ? url.origin : config.apiResource,
      rpId: url.hostname,
      idp: config.idp ? { ...config.idp, issuer: `${url.origin}/idp` } : null,
    };
    byUrl.set(baseUrl, d);
  }
  return d;
}

const RAW = Symbol("raw config");

// The config as the current tenant sees it: the same object, except that
// publicBaseUrl, apiResource, rpId and idp follow the tenant's base URL,
// corsOrigins its slug, and the apps' addresses both, read whenever they are read. Code that keeps one of them past a request (a mount
// that copies config.idp, say) keeps the tenant it was read in.
export function tenantConfig<C extends Config>(config: C): C {
  if ((config as { [RAW]?: C })[RAW]) return config;
  return new Proxy(config, {
    get(target, prop, receiver) {
      if (prop === RAW) return target;
      if (prop === "corsOrigins") return originsHere(target.corsOrigins);
      if (prop === "officeAppUrl" || prop === "driverAppUrl")
        return appHere(target[prop], tenantBaseUrl() ?? target.publicBaseUrl);
      if (typeof prop === "string" && TENANT_FIELDS.has(prop)) {
        const base = tenantBaseUrl();
        if (base !== null) return derived(target, base)[prop as keyof Derived];
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

// A cache key for what is kept per tenant address (the built-in verifier and
// authorization server): "" for the default tenant on the environment's
// address. Another tenant's key always names the tenant, even with no base URL
// of its own: it then shares the environment's addresses, but never the
// default tenant's cached signing keys, which would let a token the default
// tenant signed verify there.
export function tenantAddressKey(): string {
  const id = currentTenantId();
  const base = tenantBaseUrl() ?? "";
  return id === undefined || id === DEFAULT_TENANT_ID ? base : addressKeyOf({ id, baseUrl: base });
}
export const addressKeyOf = (t: { id: string; baseUrl: string | null }) => `${t.id} ${t.baseUrl ?? ""}`;
