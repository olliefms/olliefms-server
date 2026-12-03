import { and, eq } from "drizzle-orm";
import { builtinPrincipalOf } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { user as userTable } from "../db/schema/auth.js";
import { principal as principalTable } from "../db/schema/index.js";

// A built-in account is a user and its principal, and each has a status. A
// session, device unlock or sign-in needs both to be active. Every such
// check goes through one of the two names here.

// For a query that joins the user to its principal.
export const accountActive = and(eq(userTable.status, "active"), eq(principalTable.status, "active"));

// The account, or undefined when the user or its principal is missing or not active.
export async function findActiveAccount(store: Db | Tx, userId: string) {
  const [row] = await store
    .select({
      id: userTable.id,
      username: userTable.username,
      roles: userTable.roles,
      extraScopes: userTable.extraScopes,
      principalId: principalTable.id,
      displayName: principalTable.displayName,
    })
    .from(userTable)
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(and(eq(userTable.id, userId), accountActive))
    .limit(1);
  return row;
}
