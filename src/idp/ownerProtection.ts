import { and, arrayContains, eq, ne, sql } from "drizzle-orm";
import { builtinPrincipalOf, isRealEmail, type OwnerGuard, type Scope } from "../core/auth/public.js";
import type { Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { passkey as passkeyTable, user as userTable } from "../db/schema/auth.js";
import { principal as principalTable } from "../db/schema/index.js";
import { accountActive } from "./account.js";
import { serviceClient } from "./authority.js";
import { entitledScopes, type Role } from "./roles.js";

// Every change that can create the first owner or remove an active one takes
// this transaction lock first, before any row lock. The count it then reads
// stays true until it commits.
export const OWNER_LOCK = 0x6f6c6c69656f;

export const OWNER_ROLE: Role = "owner";

// Active or not, a holder of the role is an owner.
export const holdsOwnerRole = (roles: readonly string[]) => roles.includes(OWNER_ROLE);

// Whether the user holds the owner role. The row stays share locked until the
// transaction ends, so the role is neither granted nor taken away before the
// caller's write commits. A change to it in progress is waited for, and the
// transaction must be read committed to see it. Take this before any device
// lock. It does not block an insert that references the user.
export async function lockHoldsOwnerRole(tx: Tx, userId: string): Promise<boolean> {
  return (await lockEntitlement(tx, userId)).owner;
}

// The same lock, with every scope the user's roles and extra scopes give: what
// a caller changing the account must cover. A missing user holds nothing.
export async function lockEntitlement(
  tx: Tx,
  userId: string,
): Promise<{ owner: boolean; entitled: Scope[] }> {
  const [row] = await tx
    .select({ roles: userTable.roles, extraScopes: userTable.extraScopes })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .for("share");
  if (!row) return { owner: false, entitled: [] };
  return { owner: holdsOwnerRole(row.roles), entitled: entitledScopes(row.roles, row.extraScopes ?? []) };
}

// status is "active" only when the user and its principal both are.
export type Standing = { roles: readonly string[]; status: string };

export const isActiveOwner = (s: Standing) => s.status === "active" && s.roles.includes(OWNER_ROLE);

// The transaction must be read committed: a snapshot taken by this statement
// would predate the commit it waited for.
export async function lockOwners(tx: Tx): Promise<void> {
  await lockForTenant(tx, OWNER_LOCK);
}

// Active or not. A disabled owner is still an owner for bootstrap.
export async function anyOwnerExists(store: Pick<Tx, "select">): Promise<boolean> {
  const rows = await store
    .select({ id: userTable.id })
    .from(userTable)
    .where(arrayContains(userTable.roles, [OWNER_ROLE]))
    .limit(1);
  return rows.length > 0;
}

// True when the change takes away the last active owner. The caller holds the
// owner lock, and the user's row and its principal's.
export async function removesLastActiveOwner(
  tx: Tx,
  userId: string,
  before: Standing,
  after: Standing,
): Promise<boolean> {
  if (!isActiveOwner(before) || isActiveOwner(after)) return false;
  const others = await tx
    .select({ id: userTable.id })
    .from(userTable)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(and(ne(userTable.id, userId), accountActive, arrayContains(userTable.roles, [OWNER_ROLE])))
    .limit(1);
  return others.length === 0;
}

// Whether any owner is active now: the user and its principal both active. The
// caller holds the owner lock. A change that can take an owner's principal away
// (principal relink or unlink) compares this before and after itself.
export async function activeOwnerExists(tx: Tx): Promise<boolean> {
  const rows = await tx
    .select({ id: userTable.id })
    .from(userTable)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(and(accountActive, arrayContains(userTable.roles, [OWNER_ROLE])))
    .limit(1);
  return rows.length > 0;
}

// Whom the server writes to about the company itself (BuiltinAccounts.ownerAddresses).
export async function ownerAddresses(store: Pick<Tx, "select">): Promise<string[]> {
  const rows = await store
    .select({ email: userTable.email })
    .from(userTable)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(and(accountActive, arrayContains(userTable.roles, [OWNER_ROLE])));
  return [...new Set(rows.map((r) => r.email.toLowerCase()).filter(isRealEmail))].sort();
}

// How the core's principal status change asks about owners. The caller holds the
// owner lock, the user row and the principal row. The roles are read from the
// locked user row: active or not, a holder of the role is an owner. Only a
// disable can remove the last active owner.
export async function ownerStanding(
  tx: Tx,
  user: { id: string; status: string },
  principalStatus: string,
  next: string,
): Promise<{ owner: boolean; lastActiveOwner: boolean; entitled: Scope[] }> {
  const [row] = await tx
    .select({ roles: userTable.roles, extraScopes: userTable.extraScopes })
    .from(userTable)
    .where(eq(userTable.id, user.id));
  const owner = row !== undefined && holdsOwnerRole(row.roles);
  const entitled = row ? entitledScopes(row.roles, row.extraScopes ?? []) : [];
  if (!row || !owner || next !== "disabled") return { owner, lastActiveOwner: false, entitled };
  const active = user.status === "active" && principalStatus === "active";
  const before = { roles: row.roles, status: active ? "active" : "disabled" };
  const lastActiveOwner = await removesLastActiveOwner(tx, user.id, before, {
    roles: row.roles,
    status: next,
  });
  return { owner, lastActiveOwner, entitled };
}

export const ownerGuard: OwnerGuard = {
  lockOwners,
  standing: ownerStanding,
  activeOwnerExists,
  serviceClient,
};

// How many active owners hold no passkey: with AUTH_LOCAL_SIGNIN=false they
// cannot sign in at the authorization server, so boot warns.
export async function ownersWithoutPasskey(store: Pick<Tx, "select">): Promise<number> {
  const rows = await store
    .select({ id: userTable.id })
    .from(userTable)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(
      and(
        arrayContains(userTable.roles, [OWNER_ROLE]),
        accountActive,
        sql`not exists (select 1 from ${passkeyTable} where ${passkeyTable.userId} = ${userTable.id})`,
      ),
    );
  return rows.length;
}
