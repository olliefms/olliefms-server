import { notFound, refused } from "../cli/errors.js";
import type { Config } from "../config.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import type { DeleteReason } from "../db/schema/tenant.js";
import { pgErrorOf, UNIQUE_VIOLATION } from "../http/fields.js";
import { DEFAULT_TENANT_ID } from "./context.js";
import { stateOf } from "./state.js";
import {
  type Closure,
  createTenant,
  findTenantBySlug,
  listTenants,
  lockTenantBySlug,
  setTenantClosure,
  setTenantDeletion,
  setTenantStatus,
  type TenantRow,
} from "./store.js";

// What `olliefms tenant ...` (src/tenancy/cli.ts) and the operator's API
// (/v1/instance/tenants, src/tenancy/routes.ts) both do to the tenant list. Each
// runs in the caller's transaction and throws a refusal with a stable reason,
// which the caller audits.

export const TENANT_NAME_MAX = 200;

// Held while a tenant is added, so two at once cannot take one address. Only
// the default tenant and system work add tenants, and both get the plain key.
const TENANT_CREATE_LOCK = 0x6f6c6c7463;

// An https URL with no credentials, query or fragment, without its trailing
// slash; null for anything else.
export function parseBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // URL.search and URL.hash are empty for a bare ? or #, which stays in the URL.
  if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(url.href)) return null;
  return url.toString().replace(/\/$/, "");
}

const slugTaken = () => refused("tenant-exists", "a tenant has that slug");

// The host names the server itself answers on: a tenant given one of them would
// take the default tenant's requests.
const serverHosts = (config: Pick<Config, "publicBaseUrl" | "apiResource" | "idp">): string[] =>
  [config.publicBaseUrl, config.apiResource, config.idp?.issuer].flatMap((url) =>
    url ? [new URL(url).hostname] : [],
  );

// A base URL's host name must be its tenant's alone: a tenancy provider finds
// the tenant by host name (TenantDirectory.byHost), whatever the port or path.
export async function addTenant(
  tx: Tx,
  config: Pick<Config, "publicBaseUrl" | "apiResource" | "idp">,
  input: { slug: string; name: string; baseUrl: string | null; demo?: boolean; demoEndsAt?: Date },
): Promise<TenantRow> {
  await lockForTenant(tx, TENANT_CREATE_LOCK);
  if (await findTenantBySlug(tx, input.slug)) throw slugTaken();
  if (input.baseUrl !== null) {
    const host = new URL(input.baseUrl).hostname;
    const others = (await listTenants(tx)).flatMap((t) => (t.baseUrl ? [new URL(t.baseUrl).hostname] : []));
    if ([...serverHosts(config), ...others].includes(host)) {
      throw refused("base-url-taken", "the server or another tenant already uses that host name");
    }
  }
  try {
    return await createTenant(tx, input);
  } catch (err) {
    if (pgErrorOf(err).code === UNIQUE_VIOLATION) throw slugTaken();
    throw err;
  }
}

// The tenant, its row locked, or a refusal. A deleted one is never changed again.
async function changeable(tx: Tx, slug: string): Promise<TenantRow> {
  const row = await lockTenantBySlug(tx, slug);
  if (!row) throw notFound("no_such_tenant", "no such tenant");
  if (row.deletedAt !== null) throw refused("tenant-deleted", "the tenant was deleted");
  return row;
}

export async function changeTenantStatus(
  tx: Tx,
  slug: string,
  to: TenantRow["status"],
): Promise<{ before: TenantRow; after: TenantRow }> {
  const before = await changeable(tx, slug);
  if (to === "suspended" && before.id === DEFAULT_TENANT_ID) {
    throw refused("default-tenant", "the default tenant cannot be suspended");
  }
  if (before.status === to) return { before, after: before };
  return { before, after: (await setTenantStatus(tx, before.id, to)) ?? before };
}

// From when a tenant may only sign in and export (src/tenancy/closed.ts), and
// what its people are told of it. Closing one again replaces all of it, but
// with no time given one that is closed already stays closed since when it was.
export async function closeTenant(
  tx: Tx,
  slug: string,
  input: Omit<Closure, "from"> & { from: Date | null },
): Promise<{ before: TenantRow; after: TenantRow }> {
  const before = await changeable(tx, slug);
  if (before.id === DEFAULT_TENANT_ID) throw refused("default-tenant", "the default tenant cannot be closed");
  const now = new Date();
  const since = before.closedFrom !== null && before.closedFrom <= now ? before.closedFrom : now;
  const from = input.from ?? since;
  if (input.recordsKeptUntil !== null && input.recordsKeptUntil <= from) {
    throw refused("kept-until-too-early", "the records must be kept until after the company closes");
  }
  // The same terms again, such as a billing service repeating itself: a deletion
  // that is scheduled stays so. Any change calls it off.
  const same =
    before.closedFrom?.getTime() === from.getTime() &&
    before.closedReason === input.reason &&
    before.recordsKeptUntil?.getTime() === input.recordsKeptUntil?.getTime();
  if (same) return { before, after: before };
  return { before, after: await setTenantClosure(tx, before.id, { ...input, from }) };
}

export async function reopenTenant(tx: Tx, slug: string): Promise<{ before: TenantRow; after: TenantRow }> {
  const before = await changeable(tx, slug);
  if (before.closedFrom === null) return { before, after: before };
  return { before, after: await setTenantClosure(tx, before.id, null) };
}

// The least time between scheduling a deletion and deleting: a week's warning,
// and a day for it to be sent.
export const DELETE_LEAD_DAYS = 8;
const DAY_MS = 86_400_000;

// Says from when a closed company may be deleted; nothing is deleted by this,
// nor when the time comes (src/tenancy/deletion.ts). Setting the same again
// changes nothing; anything else starts the warnings over.
export async function scheduleDeletion(
  tx: Tx,
  slug: string,
  input: { reason: DeleteReason; after: Date | null },
): Promise<{ before: TenantRow; after: TenantRow }> {
  const before = await changeable(tx, slug);
  if (before.id === DEFAULT_TENANT_ID)
    throw refused("default-tenant", "the default tenant cannot be deleted");
  const now = Date.now();
  if (before.closedFrom === null || before.closedFrom.getTime() > now) {
    throw refused("tenant-open", "only a closed tenant can be deleted: close it first");
  }
  const kept = before.recordsKeptUntil;
  if (input.reason === "year-over" && kept === null) {
    throw refused("no-kept-until", "nothing says how long its records are kept: set that when closing it");
  }
  if (before.deleteReason === input.reason && before.deleteAfter !== null) {
    const same = input.after === null || input.after.getTime() === before.deleteAfter.getTime();
    if (same) return { before, after: before };
  }
  const soonest = Math.max(
    now + DELETE_LEAD_DAYS * DAY_MS,
    input.reason === "year-over" ? (kept?.getTime() ?? 0) : 0,
  );
  if (input.after !== null && input.after.getTime() < soonest) {
    throw refused("too-early", `it cannot be deleted before ${new Date(soonest).toISOString()}`);
  }
  const after = input.after ?? new Date(soonest);
  return { before, after: await setTenantDeletion(tx, before.id, { after, reason: input.reason }) };
}

export async function cancelDeletion(tx: Tx, slug: string): Promise<{ before: TenantRow; after: TenantRow }> {
  const before = await changeable(tx, slug);
  if (before.deleteAfter === null) return { before, after: before };
  return { before, after: await setTenantDeletion(tx, before.id, null) };
}

// A tenant whose first owner may be made from outside: not the default one,
// whose owner is made on the host, and not a suspended or closed one, where the
// link would open nothing. Its row is locked, so it is not suspended meanwhile.
export async function invitableTenant(tx: Tx, slug: string): Promise<TenantRow> {
  const tenant = await changeable(tx, slug);
  if (tenant.id === DEFAULT_TENANT_ID) {
    throw refused("default-tenant", "the default tenant's owner is made on the server's host");
  }
  if (tenant.status !== "active") throw refused("tenant-suspended", "the tenant is suspended");
  if (stateOf(tenant) === "closed") throw refused("tenant-closed", "the tenant is closed");
  // Nobody's real company: no customer is let into it by mistake.
  if (tenant.demo)
    throw refused("demo-tenant", "the tenant is a demo; its owner is made on the server's host");
  // Its links would name the server's own address, where they can't work.
  if (!tenant.baseUrl) throw refused("no-base-url", "the tenant has no base URL for its links to name");
  return tenant;
}
