import { asc, eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../../db/client.js";
import {
  accountLink,
  authKnownNetwork,
  session as sessionTable,
  user as userTable,
} from "../../db/schema/auth.js";
import { oauthAccessToken, oauthConsent, oauthRefreshToken } from "../../db/schema/idp.js";
import { BUILTIN_ISSUER } from "./directory.js";
import { endPushSubscriptions } from "./pushAccess.js";

// What the core itself does to a built-in account's rows, in either mode. A
// principal of the builtin issuer can outlive built-in mode (it is orphaned once
// OIDC_ISSUER is set), and changing it must still lock its user and sign it out,
// so a session from before never works again if the instance returns to
// built-in mode. Nothing here reads a role or a password: owner protection and
// everything else about accounts belong to the IdP (src/idp). This is the only
// core module that reads the IdP's tables, or deletes from the authorization
// server's; the boundary test keeps it so.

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

export type BuiltinRevoked = { sessions: number; refreshTokens: number; consents?: number };

// Signs the user out everywhere: deletes every session, the networks its
// password sign-ins made known to the sign-in limiter, its one-time links
// (password reset, passkey enrolment), and every refresh token
// the built-in authorization server issued them (with the access-token rows
// that point at them), its Web Push subscriptions, and with consents, every
// consent they gave a client.
// An access token already issued is a JWT: the principal's status stops it,
// or it expires. Passkeys stay.
//
// The user row stays update-locked from before the first delete until the
// caller commits. The authorization server share-locks it to confirm each
// grant it has just written (src/idp/issuance.ts), so a grant written while
// this runs is either deleted here or refused there. Sessions go first: a
// refresh token or code exchange still inserting for one of them then waits
// for this transaction and fails its foreign key, instead of landing between
// two of these deletes and outliving them.
export async function revokeUserCredentials(
  tx: Tx,
  userId: string,
  options: { consents?: boolean } = {},
): Promise<BuiltinRevoked> {
  await lockBuiltinUser(tx, userId);
  const sessions = await tx
    .delete(sessionTable)
    .where(eq(sessionTable.userId, userId))
    .returning({ id: sessionTable.id });
  // The networks the user signed in from no longer skip the sign-in pace.
  await tx.delete(authKnownNetwork).where(eq(authKnownNetwork.userId, userId));
  // A link issued before this is no way back in after it.
  await tx.delete(accountLink).where(eq(accountLink.userId, userId));
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  const refreshTokens = await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.userId, userId))
    .returning({ id: oauthRefreshToken.id });
  await endPushSubscriptions(tx, { issuer: BUILTIN_ISSUER, subject: userId });
  const consents = options.consents
    ? await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId)).returning({ id: oauthConsent.id })
    : null;
  return {
    sessions: sessions.length,
    refreshTokens: refreshTokens.length,
    ...(consents ? { consents: consents.length } : {}),
  };
}

// A built-in user changes their own display name (PATCH /v1/me): the account
// keeps the same name its principal shows. The caller holds the user's lock.
export async function renameBuiltinUser(tx: Tx, userId: string, name: string): Promise<void> {
  await tx.update(userTable).set({ name }).where(eq(userTable.id, userId));
}
