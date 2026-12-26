import type { Context, MiddlewareHandler } from "hono";
import type { Db } from "../db/client.js";
import { BRAND_SHOWN_PATH } from "../email/paths.js";
import { Problem } from "../http/problems.js";
import type {
  TenancyProvider,
  TenantDirectory,
  TenantInfo,
  TenantRequest,
  TenantResolution,
} from "../module-api/index.js";
import { DEFAULT_TENANT_ID, runInTenant } from "./context.js";
import { tenantNow } from "./service.js";
import { stateOf } from "./state.js";
import { findTenantBySlug, listTenants, type TenantRow } from "./store.js";
import { onTenantGone } from "./urls.js";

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
  // A closed company is served still (it may sign in and export), so a provider
  // maps its address as before.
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

// An address that no tenant has: 404 with nothing in it. An app on an address of
// its own asks for the company before anyone signs in, and has to be able to
// tell this from a server it can't reach. No tenant means no list of allowed
// origins (src/http/cors.ts), so on that one path any page may read it: it
// tells nothing that asking without a browser wouldn't.
function nobody(c: Context): Response {
  const asked = c.req.path === BRAND_SHOWN_PATH && (c.req.method === "GET" || c.req.method === "HEAD");
  return c.body(null, 404, asked ? { "access-control-allow-origin": "*" } : {});
}

// Requests for a suspended tenant, between the middleware that finds the tenant and
// the gate that refuses them: decided once, as the tenant may resume in between.
const suspended = new WeakSet<Request>();

// The first middleware: resolves the tenant, answers an unknown host 404 with no
// body, and runs everything after it as the tenant. A Host that makes no URL
// (999.1.1.1), which @hono/node-server passes on, is answered 400 the same way.
// prepare, when given, runs once per tenant and process on its first request
// (not for the default tenant, which boot prepares), inside the tenant: the
// built-in identity provider readies the tenant's signing key there.
export function tenantMiddleware(db: Db, tenancy: Tenancy, prepare?: () => Promise<void>): MiddlewareHandler {
  const prepared = new Map<string, Promise<void>>();
  onTenantGone(({ id }) => prepared.delete(id));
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
  return async (c, next) => {
    if (!URL.canParse(c.req.url)) return c.body(null, 400);
    const url = new URL(c.req.url);
    const resolution = await tenancy.resolve({
      host: url.hostname.toLowerCase(),
      method: c.req.method,
      path: url.pathname,
      headers: c.req.raw.headers,
    });
    if ("notFound" in resolution) return nobody(c);
    if ("redirect" in resolution) return c.redirect(resolution.redirect, 302);
    // A single-tenant server serves its default tenant, which cannot be
    // suspended, and needs no lookup.
    if (!tenancy.multiTenant) return runInTenant(resolution.tenant, () => next());
    const row = await tenantNow(db, resolution.tenant);
    if (!row) return nobody(c);
    const state = stateOf(row);
    // As if it had never been: its name is nobody's business.
    if (state === "deleted") return nobody(c);
    // A suspended tenant is refused by the gate below, and a closed company goes on:
    // src/tenancy/closed.ts decides what it may do.
    if (state === "suspended") suspended.add(c.req.raw);
    else await prepareOnce(resolution.tenant);
    await runInTenant(resolution.tenant, () => next());
  };
}

// A suspended tenant is answered 403 on every path. Mounted right after CORS, so an
// app on an address of its own can read why, and before anything else is done.
export const suspendedGate: MiddlewareHandler = async (c, next) =>
  suspended.has(c.req.raw) ? tenantSuspended().respond(c) : next();
