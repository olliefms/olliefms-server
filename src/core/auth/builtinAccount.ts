import { asc, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import { session as sessionTable, user as userTable } from "../../db/schema/auth.js";

// What the core itself does to a built-in account's rows, in either mode. A
// principal of the builtin issuer can outlive built-in mode (it is orphaned once
// OIDC_ISSUER is set), and changing it must still lock its user and sign it out,
// so a session from before never works again if the instance returns to
// built-in mode. Nothing here reads a role or a password: owner protection and
// everything else about accounts belong to the IdP (src/idp). This is the only
// core module that reads the IdP's tables; the boundary test keeps it so.

// Locks the user row, for a principal status change. Undefined when there is none.
export async function lockBuiltinUser(tx: Tx, userId: string) {
  const [row] = await tx
    .select({ id: userTable.id, status: userTable.status })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .for("no key update");
  return row;
}

// Locks the user rows of the built-in pairs a principal change touches, in id order.
export async function lockBuiltinUsers(tx: Tx, userIds: readonly string[]): Promise<void> {
  if (!userIds.length) return;
  await tx
    .select({ id: userTable.id })
    .from(userTable)
    .where(inArray(userTable.id, [...userIds]))
    .orderBy(asc(userTable.id))
    .for("no key update");
}

export async function builtinUserExists(db: Db, userId: string): Promise<boolean> {
  const [row] = await db.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, userId));
  return row !== undefined;
}

// Signs the user out everywhere: deletes every session. Passkeys stay.
export async function revokeUserCredentials(tx: Tx, userId: string): Promise<{ sessions: number }> {
  const sessions = await tx
    .delete(sessionTable)
    .where(eq(sessionTable.userId, userId))
    .returning({ id: sessionTable.id });
  return { sessions: sessions.length };
}
