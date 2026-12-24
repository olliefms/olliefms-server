import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import { currentTenantId, DEFAULT_TENANT_ID } from "./context.js";
import { closingOf, stateOf } from "./state.js";
import { findTenant, noteDemoUsed, type TenantRow } from "./store.js";
import { noteTenant, onTenantGone, TENANT_PLACEHOLDER, tenantSlug } from "./urls.js";

// How long a tenant's row is trusted before it is read again: a suspension or a
// closing takes effect on every instance within this.
const STATE_TTL_MS = 10_000;
type Known = { row: TenantRow | undefined; at: number };
const caches = new WeakMap<object, Map<string, Known>>();

// The tenant's row, at most ten seconds old. Its address is learnt with it.
export async function tenantNow(db: Pick<Db, "select">, id: string): Promise<TenantRow | undefined> {
  let cache = caches.get(db);
  if (!cache) {
    const made = new Map<string, Known>();
    cache = made;
    caches.set(db, made);
    onTenantGone(({ id }) => made.delete(id));
  }
  const now = Date.now();
  const hit = cache.get(id);
  if (hit && now - hit.at < STATE_TTL_MS) return hit.row;
  const row = await findTenant(db, id);
  if (row) noteTenant(row);
  cache.set(id, { row, at: now });
  return row;
}

// Whether the tenant the code runs as is served in full: a stream opened before
// its company closed ends at its next check. The default tenant always is.
export async function servedInFull(db: Pick<Db, "select">): Promise<boolean> {
  const id = currentTenantId();
  if (id === undefined || id === DEFAULT_TENANT_ID) return true;
  const row = await tenantNow(db, id);
  return row !== undefined && stateOf(row) === "active";
}

// Whether the tenant the code runs as is a demo: one made on the host
// (src/demo/codes.ts), or one made for a visitor (src/demo/visitors.ts). The
// default tenant never is.
export async function demoNow(db: Pick<Db, "select">): Promise<"standing" | "visitor" | null> {
  const id = currentTenantId();
  if (id === undefined || id === DEFAULT_TENANT_ID) return null;
  const row = await tenantNow(db, id);
  if (!row?.demo) return null;
  return row.demoEndsAt === null ? "standing" : "visitor";
}

// Somebody is using a visitor's demo. Asked of the database once a minute at most.
const NOTE_EVERY_MS = 60_000;
const noted = new Map<string, number>();
onTenantGone(({ id }) => noted.delete(id));
export async function noteUsed(db: Pick<Db, "update">, id: string): Promise<void> {
  const now = Date.now();
  if (now - (noted.get(id) ?? 0) < NOTE_EVERY_MS) return;
  noted.set(id, now);
  await noteDemoUsed(db, id);
}

// The company as GET /v1/me shows it. Why and until when is for those who may
// take its records away or administer it, not for every driver.
export async function companyShown(
  db: Pick<Db, "select">,
  accountUrl: string | null,
  scopes: readonly string[],
) {
  const admin = hasScope(scopes, SCOPE.systemAdmin);
  const id = currentTenantId();
  const row = id === undefined || id === DEFAULT_TENANT_ID ? undefined : await tenantNow(db, id);
  return {
    status: row && stateOf(row) !== "active" ? ("closed" as const) : ("active" as const),
    closing: row && (admin || hasScope(scopes, SCOPE.companyExport)) ? closingOf(row) : null,
    accountUrl: admin ? (accountUrl?.replaceAll(TENANT_PLACEHOLDER, tenantSlug()) ?? null) : null,
  };
}
