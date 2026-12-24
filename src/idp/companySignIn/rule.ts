import { and, eq } from "drizzle-orm";
import { SCOPE, type Scope } from "../../core/auth/public.js";
import type { Db, Tx } from "../../db/client.js";
import { user as userTable } from "../../db/schema/auth.js";
import { companyIdentity, companySignIn } from "../../db/schema/companySignIn.js";
import { idpNow } from "../idpClock.js";
import { entitledScopes } from "../roles.js";

// What "everyone signs in at the company's own server" means (required,
// docs/design/company-sign-in.md): an account's own password or passkey no
// longer lets it in, and what it is signed in with stops working recheckDays
// after it was last at the provider, sessions and apps alike. So whoever the
// company takes off its server is out of here within that time.
//
// Administrators (system:admin) are never held to it: they are the way back in
// when the provider is down, gone or set up wrong.

type Store = Pick<Db | Tx, "select">;

const DAY_MS = 24 * 60 * 60 * 1000;

export const isAdministrator = (scopes: readonly Scope[]) => scopes.includes(SCOPE.systemAdmin);

export async function administers(store: Store, userId: string): Promise<boolean> {
  const [row] = await store
    .select({ roles: userTable.roles, extraScopes: userTable.extraScopes })
    .from(userTable)
    .where(eq(userTable.id, userId));
  return row !== undefined && isAdministrator(entitledScopes(row.roles, row.extraScopes ?? []));
}

// How the account stands under the rule: null when it is not held to it, or
// when it last signed in at the provider.
async function heldTo(store: Store, userId: string) {
  const [row] = await store
    .select({ recheckDays: companySignIn.recheckDays, lastSignInAt: companyIdentity.lastSignInAt })
    .from(companySignIn)
    .leftJoin(
      companyIdentity,
      and(eq(companyIdentity.userId, userId), eq(companyIdentity.issuer, companySignIn.issuer)),
    )
    .where(and(eq(companySignIn.enabled, true), eq(companySignIn.required, true)));
  if (!row || (await administers(store, userId))) return null;
  return row;
}

// Its password or passkey is no way in.
export const ownSignInRefused = async (store: Store, userId: string): Promise<boolean> =>
  (await heldTo(store, userId)) !== null;

// It has to go by the provider again before anything it is signed in with works.
export async function companySignInOwed(store: Store, userId: string): Promise<boolean> {
  const held = await heldTo(store, userId);
  if (!held) return false;
  return (
    held.lastSignInAt === null ||
    held.lastSignInAt.getTime() + held.recheckDays * DAY_MS <= idpNow().getTime()
  );
}
