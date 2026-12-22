import { notFound, refused } from "../cli/errors.js";
import type { Tx } from "../db/client.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { DEFAULT_TENANT_ID } from "./context.js";
import {
  createTenant,
  findTenantBySlug,
  lockTenantBySlug,
  setTenantStatus,
  type TenantRow,
} from "./store.js";

// What `olliefms tenant ...` (src/tenancy/cli.ts) and the operator's API
// (/v1/instance/tenants, src/tenancy/routes.ts) both do to the tenant list. Each
// runs in the caller's transaction and throws a refusal with a stable reason,
// which the caller audits.

export const TENANT_NAME_MAX = 200;

// An https URL with no credentials, query or fragment, without its trailing
// slash; null for anything else.
export function parseBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return url.toString().replace(/\/$/, "");
}

const slugTaken = () => refused("tenant-exists", "a tenant has that slug");

export async function addTenant(
  tx: Tx,
  input: { slug: string; name: string; baseUrl: string | null },
): Promise<TenantRow> {
  if (await findTenantBySlug(tx, input.slug)) throw slugTaken();
  try {
    return await createTenant(tx, input);
  } catch (err) {
    if (pgErrorOf(err).code === UNIQUE_VIOLATION) throw slugTaken();
    throw err;
  }
}

export async function changeTenantStatus(
  tx: Tx,
  slug: string,
  to: TenantRow["status"],
): Promise<{ before: TenantRow; after: TenantRow }> {
  const before = await lockTenantBySlug(tx, slug);
  if (!before) throw notFound("no_such_tenant", "no such tenant");
  if (to === "suspended" && before.id === DEFAULT_TENANT_ID) {
    throw refused("default-tenant", "the default tenant cannot be suspended");
  }
  if (before.status === to) return { before, after: before };
  return { before, after: (await setTenantStatus(tx, before.id, to)) ?? before };
}
