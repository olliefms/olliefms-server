import { eq } from "drizzle-orm";
import { BUILTIN_ISSUER, type Scope } from "../core/auth/public.js";
import type { Tx } from "../db/client.js";
import { user as userTable } from "../db/schema/auth.js";
import { principal as principalTable } from "../db/schema/index.js";
import { UUID_RE } from "../ids.js";
import { lockOwners } from "./ownerProtection.js";
import { entitledScopes } from "./roles.js";

// What a principal is entitled to now (BuiltinAccounts.entitlement), for the
// caller of a write that administers accounts or creates something durable.
// First in the caller's read-committed transaction: the owner lock, then the
// account's user row and principal row share locked in that order (the user
// first, as every writer of both takes them), so a change of roles, extra
// scopes or status waits for the caller's write, and one in progress is
// waited for and read once committed. Every admin write takes the owner lock
// first, so two of them never lock two user rows in opposite orders.
//
// Null when the principal is missing, not a built-in account, or the user or
// the principal is not active. A service principal (#17) is entitled to its
// client's scopes; that is decided here.
export async function entitlementOf(tx: Tx, principalId: string): Promise<Scope[] | null> {
  await lockOwners(tx);
  if (!UUID_RE.test(principalId)) return null;
  const byId = eq(principalTable.id, principalId.toLowerCase());
  const [seen] = await tx
    .select({ issuer: principalTable.issuer, subject: principalTable.subject })
    .from(principalTable)
    .where(byId);
  if (!seen || seen.issuer !== BUILTIN_ISSUER || !UUID_RE.test(seen.subject)) return null;
  const [user] = await tx
    .select({ roles: userTable.roles, extraScopes: userTable.extraScopes, status: userTable.status })
    .from(userTable)
    .where(eq(userTable.id, seen.subject))
    .for("share");
  const [row] = await tx
    .select({ issuer: principalTable.issuer, subject: principalTable.subject, status: principalTable.status })
    .from(principalTable)
    .where(byId)
    .for("share");
  if (!user || !row || row.issuer !== seen.issuer || row.subject !== seen.subject) return null;
  if (user.status !== "active" || row.status !== "active") return null;
  return entitledScopes(user.roles, user.extraScopes ?? []);
}
