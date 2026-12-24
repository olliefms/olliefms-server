import { eq } from "drizzle-orm";
import { BUILTIN_ISSUER, fromWire, type Scope } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { user as userTable } from "../db/schema/auth.js";
import { oauthClient } from "../db/schema/idp.js";
import { principal as principalTable } from "../db/schema/index.js";
import { UUID_RE } from "../ids.js";
import { companySignInOwed } from "./companySignIn/rule.js";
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
// the principal is not active, or the user owes a sign-in at the company's own
// server. A service principal is entitled to its
// client's registered scopes while the client is an enabled service account
// and the principal active; its client row is share locked before the
// principal row, the order the service-account operations take them in
// (src/idp/serviceAccounts.ts).
export async function entitlementOf(tx: Tx, principalId: string, prefix: string): Promise<Scope[] | null> {
  await lockOwners(tx);
  if (!UUID_RE.test(principalId)) return null;
  const byId = eq(principalTable.id, principalId.toLowerCase());
  const [seen] = await tx
    .select({ issuer: principalTable.issuer, subject: principalTable.subject, kind: principalTable.kind })
    .from(principalTable)
    .where(byId);
  if (!seen || seen.issuer !== BUILTIN_ISSUER) return null;
  if (seen.kind === "service" && !UUID_RE.test(seen.subject)) {
    return serviceEntitlement(tx, principalId.toLowerCase(), seen.subject, prefix);
  }
  if (!UUID_RE.test(seen.subject)) return null;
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
  // Out until they were at their company's own sign-in server again.
  if (await companySignInOwed(tx, seen.subject)) return null;
  return entitledScopes(user.roles, user.extraScopes ?? []);
}

async function serviceEntitlement(
  tx: Tx,
  principalId: string,
  clientId: string,
  prefix: string,
): Promise<Scope[] | null> {
  const [client] = await tx
    .select({
      kind: oauthClient.kind,
      disabled: oauthClient.disabled,
      scopes: oauthClient.clientCredentialsScopes,
    })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .for("share");
  const [row] = await tx
    .select({ issuer: principalTable.issuer, subject: principalTable.subject, status: principalTable.status })
    .from(principalTable)
    .where(eq(principalTable.id, principalId))
    .for("share");
  if (client?.kind !== "service" || client.disabled === true) return null;
  if (!row || row.issuer !== BUILTIN_ISSUER || row.subject !== clientId || row.status !== "active")
    return null;
  return registeredScopes(client.scopes, prefix);
}

const registeredScopes = (wire: readonly string[] | null, prefix: string): Scope[] =>
  (wire ?? []).flatMap((name) => {
    const scope = fromWire(name, prefix);
    return scope ? [scope] : [];
  });

// A service principal's client: its registered scopes (wire names), enabled
// or not, which a caller changing that principal must cover, and whether it
// is enabled. Null when the client is not a service account. Read
// without a lock: a service account's scopes never change, and the caller
// holds the owner lock, which every service-account change takes first.
export async function serviceClient(
  store: Db | Tx,
  clientId: string,
): Promise<{ scopes: readonly string[]; enabled: boolean } | null> {
  const [client] = await store
    .select({
      kind: oauthClient.kind,
      scopes: oauthClient.clientCredentialsScopes,
      disabled: oauthClient.disabled,
    })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId));
  if (client?.kind !== "service") return null;
  return { scopes: client.scopes ?? [], enabled: client.disabled !== true };
}
