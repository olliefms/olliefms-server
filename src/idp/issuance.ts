import { eq, inArray } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { session as sessionTable, user as userTable } from "../db/schema/auth.js";
import { oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken } from "../db/schema/idp.js";
import { entitlementOf } from "./grant.js";
import { hashSecret } from "./secrets.js";

// What a revocation ends stays ended, however it interleaves with issuance.
//
// The plugin writes on its own connection, one statement at a time: a refresh
// marks the old row used and then inserts the new one, a code exchange inserts
// a refresh token for the code's session, and a consent is stored before its
// code. A revocation that commits between those statements cannot see the row
// still to come, so on its own it would leave a refresh token (or a consent)
// behind. Every response that carries a grant is therefore confirmed after
// the plugin has written it, in a transaction that first share-locks the user
// row and the client row:
//
//   - every credential revocation (revokeUserCredentials) holds an update lock
//     on the user row from before it deletes anything until it commits, and
//   - every change that ends a client's grants (disable, remove, a seed-file
//     change of its authentication or redirect URIs) holds an update lock on
//     the client row the same way (src/idp/clients.ts),
//
// so the confirmation either runs wholly before such a change, whose deletes
// then see and remove what the plugin wrote, or wholly after it, and then
// finds what the grant stood on gone: the refresh token presented, or the
// session the code was issued in; the account inactive; or the client
// disabled, removed or changed since the request began. It then deletes what
// was just written and the response is withheld. No timing is assumed.

// A client as the request found it, before the plugin ran.
export type ClientVersion = { clientId: string; updatedAt: number | null };

export async function clientVersion(db: Db, clientId: string): Promise<ClientVersion | null> {
  const [row] = await db
    .select({ updatedAt: oauthClient.updatedAt, disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .limit(1);
  if (!row || row.disabled) return null;
  return { clientId, updatedAt: row.updatedAt?.getTime() ?? null };
}

// Waits for a revocation of the user, or a change of the client, in progress.
async function shareLock(tx: Tx, userId: string, clientId: string) {
  const [user] = await tx
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .for("share");
  const [client] = await tx
    .select({ updatedAt: oauthClient.updatedAt, disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .for("share");
  return { user, client };
}

// What a grant stood on when the request began: the refresh token presented
// (its stored hash), or the session its code was issued in.
export type Anchor = { refreshTokenHash: string } | { sessionId: string };

// Whether the tokens the plugin has just issued for this user and client may
// be handed out. When not, the refresh token among them (issuedRefreshToken,
// as sent to the client) is deleted with any access-token row pointing at it.
export async function confirmIssued(
  db: Db,
  grant: { userId: string; client: ClientVersion; anchor: Anchor },
  issuedRefreshToken: string | null,
): Promise<boolean> {
  return db.transaction(
    async (tx) => {
      const { user, client } = await shareLock(tx, grant.userId, grant.client.clientId);
      let stands =
        user !== undefined &&
        client !== undefined &&
        client.disabled !== true &&
        (client.updatedAt?.getTime() ?? null) === grant.client.updatedAt &&
        (await entitlementOf(tx, grant.userId)) !== null;
      if (stands) stands = await anchorStands(tx, grant.anchor);
      if (!stands && issuedRefreshToken !== null) await deleteIssued(tx, issuedRefreshToken);
      return stands;
    },
    { isolationLevel: "read committed" },
  );
}

// A refresh token just issued and withheld, with any access-token row pointing at it.
export async function discardIssued(db: Db, issuedRefreshToken: string): Promise<void> {
  await db.transaction((tx) => deleteIssued(tx, issuedRefreshToken));
}

async function deleteIssued(tx: Tx, issuedRefreshToken: string) {
  const issued = await tx
    .select({ id: oauthRefreshToken.id })
    .from(oauthRefreshToken)
    .where(eq(oauthRefreshToken.token, hashSecret(issuedRefreshToken)));
  const ids = issued.map((row) => row.id);
  if (!ids.length) return;
  await tx.delete(oauthAccessToken).where(inArray(oauthAccessToken.refreshId, ids));
  await tx.delete(oauthRefreshToken).where(inArray(oauthRefreshToken.id, ids));
}

async function anchorStands(tx: Tx, anchor: Anchor): Promise<boolean> {
  if ("refreshTokenHash" in anchor) {
    const [row] = await tx
      .select({ id: oauthRefreshToken.id })
      .from(oauthRefreshToken)
      .where(eq(oauthRefreshToken.token, anchor.refreshTokenHash))
      .limit(1);
    return row !== undefined;
  }
  const [row] = await tx
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(eq(sessionTable.id, anchor.sessionId))
    .limit(1);
  return row !== undefined;
}

// After a consent: a user who is no longer active holds no consent, whatever
// the plugin stored while a disable was committing. Returns whether the
// account is still active.
export async function confirmConsent(db: Db, userId: string): Promise<boolean> {
  return db.transaction(
    async (tx) => {
      await tx.select({ id: userTable.id }).from(userTable).where(eq(userTable.id, userId)).for("share");
      if ((await entitlementOf(tx, userId)) !== null) return true;
      await tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId));
      return false;
    },
    { isolationLevel: "read committed" },
  );
}
