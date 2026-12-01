import { and, arrayContains, ne, sql } from "drizzle-orm";
import { builtinPrincipalOf } from "../core/auth/directory.js";
import type { Tx } from "../db/client.js";
import { principal as principalTable, user as userTable } from "../db/schema/index.js";
import { accountActive } from "./account.js";
import type { Role } from "./roles.js";

// Every change that can create the first owner or remove an active one takes
// this transaction lock first, before any row lock. The count it then reads
// stays true until it commits.
export const OWNER_LOCK = 0x6f6c6c69656f;

export const OWNER_ROLE: Role = "owner";

// status is "active" only when the user and its principal both are.
export type Standing = { roles: readonly string[]; status: string };

export const isActiveOwner = (s: Standing) => s.status === "active" && s.roles.includes(OWNER_ROLE);

// The transaction must be read committed: a snapshot taken by this statement
// would predate the commit it waited for.
export async function lockOwners(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${OWNER_LOCK}::bigint)`);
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
