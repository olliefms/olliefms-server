import { AsyncLocalStorage } from "node:async_hooks";

// Which tenant the code running now works for (ADR 0002 section 5,
// docs/operations/tenancy.md). Set by the request middleware
// (src/tenancy/middleware.ts), the job runner and the CLI; read by the database
// pool (src/db/client.ts), which hands it to Postgres as app.tenant_id on every
// connection it gives out, where row-level security filters every table by it.
// No store function passes a tenant to a query.

// The one tenant of a self-hosted install, and the tenant every row that
// existed before tenancy belongs to (migration 0046). Fixed, so every install
// agrees on it.
export const DEFAULT_TENANT_ID = "00000000-0000-0000-0000-000000000001";
export const DEFAULT_TENANT_SLUG = "default";

export type TenantScope =
  // Rows of one tenant only.
  | { kind: "tenant"; tenantId: string }
  // Every tenant's rows: cross-tenant work only (asSystem).
  | { kind: "system" };

const storage = new AsyncLocalStorage<TenantScope>();

// The tenant of code that set none. A single-tenant server (no tenancy
// provider) sets its one tenant at boot, and the CLI the tenant it was given,
// so nothing they run can miss one. A multi-tenant server sets none: code
// outside any tenant then sees no rows and can insert none, which fails closed.
let fallback: string | undefined;

export function setFallbackTenant(tenantId: string | undefined): void {
  fallback = tenantId;
}

export function fallbackTenant(): string | undefined {
  return fallback;
}

// The context set, or the fallback tenant when none is.
export function tenantScope(): TenantScope | undefined {
  return storage.getStore() ?? (fallback ? { kind: "tenant", tenantId: fallback } : undefined);
}

// The tenant of the code running now, or undefined outside any tenant (system
// work, or no context and no fallback).
export function currentTenantId(): string | undefined {
  const s = tenantScope();
  return s?.kind === "tenant" ? s.tenantId : undefined;
}

// The tenant, or an error: for code that cannot run without one.
export function requireTenantId(): string {
  const id = currentTenantId();
  if (!id) throw new Error("no tenant in context");
  return id;
}

// Whether the code runs in the default tenant, the only one an operator scope
// counts in (scopesHere, src/core/auth/scopes.ts).
export const inDefaultTenant = (): boolean => currentTenantId() === DEFAULT_TENANT_ID;

// Runs fn in the scope. A lazy thenable fn returns (a drizzle query is one: it
// runs when awaited) is awaited inside the scope, or it would run outside it.
function within<T>(scope: TenantScope, fn: () => T): T {
  return storage.run(scope, () => {
    const result = fn();
    if (
      result !== null &&
      typeof result === "object" &&
      typeof (result as { then?: unknown }).then === "function"
    ) {
      return (async () => await result)() as T;
    }
    return result;
  });
}

export function runInTenant<T>(tenantId: string, fn: () => T): T {
  return within({ kind: "tenant", tenantId }, fn);
}

// Cross-tenant work: the connection sees every tenant's rows and inserts get no
// tenant by default. Only the callers test/unit/tenancy-system.test.ts lists may
// use it; a new one needs review.
export function asSystem<T>(fn: () => T): T {
  return within({ kind: "system" }, fn);
}
