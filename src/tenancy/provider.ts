import type { MiddlewareHandler } from "hono";
import type { Db } from "../db/client.js";
import { Problem } from "../http/problems.js";
import type {
  TenancyProvider,
  TenantDirectory,
  TenantInfo,
  TenantRequest,
  TenantResolution,
} from "../module-api/index.js";
import { DEFAULT_TENANT_ID, runInTenant } from "./context.js";
import { findTenant, findTenantBySlug, listTenants, type TenantRow } from "./store.js";
import { noteTenantBaseUrl } from "./urls.js";

// Which tenant a request is for (ADR 0002 section 5, docs/operations/tenancy.md).
// Without a provider from a module the server serves its one tenant, `default`,
// on every host: a self-hosted install. A module may provide a multi-tenant
// provider (TenancyProvider in the module interface), which the hosted service
// uses to map host names to tenants.
export type Tenancy = {
  // True when a module provides the provider: more than one tenant is served,
  // so code outside any tenant gets no fallback and sees nothing.
  readonly multiTenant: boolean;
  resolve(request: TenantRequest): Promise<TenantResolution>;
};

const info = (t: TenantRow): TenantInfo => ({
  id: t.id,
  slug: t.slug,
  name: t.name,
  status: t.status,
  baseUrl: t.baseUrl,
});

function hostOf(url: string | null): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function tenantDirectory(db: Db): TenantDirectory {
  return {
    bySlug: async (slug) => {
      const t = await findTenantBySlug(db, slug);
      return t ? info(t) : undefined;
    },
    byHost: async (host) => {
      const want = host.toLowerCase();
      const t = (await listTenants(db)).find((x) => hostOf(x.baseUrl) === want);
      return t ? info(t) : undefined;
    },
  };
}

export const singleTenant: Tenancy = {
  multiTenant: false,
  resolve: async () => ({ tenant: DEFAULT_TENANT_ID }),
};

export function moduleTenancy(db: Db, provider: TenancyProvider): Tenancy {
  const directory = tenantDirectory(db);
  return { multiTenant: true, resolve: (request) => provider.resolve(request, directory) };
}

export const tenantSuspended = () =>
  new Problem(403, "tenant-suspended", "Tenant Suspended", "This fleet's service is suspended");

// How long a tenant's status is trusted before it is read again: a suspension
// takes effect on every instance within this.
const STATUS_TTL_MS = 10_000;

// The first middleware: resolves the tenant, answers an unknown host 404 with no
// body and a suspended tenant 403, and runs everything after it as the tenant.
// prepare, when given, runs once per tenant and process on its first request
// (not for the default tenant, which boot prepares), inside the tenant: the
// built-in identity provider readies the tenant's signing key there.
export function tenantMiddleware(db: Db, tenancy: Tenancy, prepare?: () => Promise<void>): MiddlewareHandler {
  const prepared = new Map<string, Promise<void>>();
  const prepareOnce = (id: string) => {
    if (!prepare || id === DEFAULT_TENANT_ID) return undefined;
    let p = prepared.get(id);
    if (!p) {
      p = runInTenant(id, prepare);
      prepared.set(id, p);
      // A failure is tried again by the next request.
      p.catch(() => prepared.delete(id));
    }
    return p;
  };
  const statuses = new Map<string, { status: TenantRow["status"] | "missing"; at: number }>();
  // The tenant's base URL is learnt with its status (src/tenancy/urls.ts).
  const statusOf = async (id: string) => {
    const now = Date.now();
    const hit = statuses.get(id);
    if (hit && now - hit.at < STATUS_TTL_MS) return hit.status;
    const t = await findTenant(db, id);
    const status = t?.status ?? "missing";
    if (t) noteTenantBaseUrl(t.id, t.baseUrl);
    statuses.set(id, { status, at: now });
    return status;
  };
  return async (c, next) => {
    const url = new URL(c.req.url);
    const resolution = await tenancy.resolve({
      host: url.hostname.toLowerCase(),
      method: c.req.method,
      path: url.pathname,
      headers: c.req.raw.headers,
    });
    if ("notFound" in resolution) return c.body(null, 404);
    if ("redirect" in resolution) return c.redirect(resolution.redirect, 302);
    // A single-tenant server serves its default tenant, which cannot be
    // suspended, and needs no lookup.
    if (!tenancy.multiTenant) return runInTenant(resolution.tenant, () => next());
    const status = await statusOf(resolution.tenant);
    if (status === "missing") return c.body(null, 404);
    if (status === "suspended") return tenantSuspended().respond(c);
    await prepareOnce(resolution.tenant);
    await runInTenant(resolution.tenant, () => next());
  };
}
