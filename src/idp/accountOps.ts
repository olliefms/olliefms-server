import { and, eq } from "drizzle-orm";
import type { AuditDraft } from "../cli/audit.js";
import { failed, refused } from "../cli/errors.js";
import { effectiveStatus, type UserRecord } from "../cli/output.js";
import type { Config } from "../config.js";
import { NOTHING_REVOKED, revokeUserCredentials, type Scope } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { account as accountTable } from "../db/schema/auth.js";
import { authOn, createAccount, lockUser, revocation, setAccountStatus, updateUser } from "./cli/accounts.js";
import { assertGrantable, assertUsableEmail } from "./cli/args.js";
import { type IssuedLink, issueLink, type LinkPurpose } from "./links.js";
import { lockOwners, OWNER_ROLE, removesLastActiveOwner, type Standing } from "./ownerProtection.js";
import { hashNewPassword } from "./passwordWork.js";
import type { Role } from "./roles.js";

// The built-in accounts' changes, shared by the CLI (src/idp/cli/user.ts) and
// the admin API (src/idp/admin/users.ts). Each runs in the caller's
// transaction, which must be read committed, takes its locks in the one order
// (the owner lock when the change can create the first owner or remove an
// active one, then the user row, then its principal's), and fills in the
// caller's audit draft. A refusal is a CliError (refused or not found) with the
// CLI's stable reason, which the CLI prints and the API maps to a problem.
//
// guard: the caller's own judgement, made under those locks from the locked
// rows, before anything is written. user is the target as it is (null for a
// new one), after is what it will hold. The CLI passes none: it is the host's
// break-glass. The API passes its access decision (src/policy/accounts.ts).

export type AccountChange = { roles: readonly string[]; extraScopes: readonly string[] };
export type AccountGuard = (target: { user: UserRecord | null; after: AccountChange }) => void;

const none: AccountGuard = () => {};

const heldBy = (user: UserRecord): AccountChange => ({
  roles: user.roles,
  extraScopes: user.extraScopes ?? [],
});

// What owner protection weighs: a user counts as active only when both statuses are.
export const standing = (user: UserRecord): Standing => ({
  roles: user.roles,
  status: effectiveStatus(user),
});

export async function keepAnOwner(tx: Tx, userId: string, before: Standing, after: Standing) {
  if (await removesLastActiveOwner(tx, userId, before, after)) {
    throw refused("last-owner", "that would leave no active owner");
  }
}

export type NewAccount = {
  username: string;
  password?: string | { hash: string };
  roles: Role[];
  extraScopes: Scope[];
  allowPrivileged: boolean;
  emailVerified: boolean;
  displayName?: string;
  email?: string;
};

export async function addAccount(
  tx: Tx,
  config: Config,
  input: NewAccount,
  draft: AuditDraft,
  guard: AccountGuard = none,
): Promise<UserRecord> {
  if (input.roles.includes(OWNER_ROLE)) await lockOwners(tx);
  assertUsableEmail(input.email);
  assertGrantable(input.extraScopes, input.allowPrivileged);
  guard({ user: null, after: { roles: input.roles, extraScopes: input.extraScopes } });
  const created = await createAccount(tx, config, {
    username: input.username,
    roles: input.roles,
    extraScopes: input.extraScopes,
    emailVerified: input.emailVerified,
    ...(input.password !== undefined ? { password: input.password } : {}),
    ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
    ...(input.email !== undefined ? { email: input.email } : {}),
  });
  draft.target = created.id;
  draft.detail.userId = created.id;
  return created;
}

// Both statuses disabled, and signed out everywhere with every consent.
export async function disableAccount(tx: Tx, ref: string, draft: AuditDraft, guard: AccountGuard = none) {
  await lockOwners(tx);
  const user = await lockUser(tx, ref, draft);
  guard({ user, after: heldBy(user) });
  await keepAnOwner(tx, user.id, standing(user), { roles: user.roles, status: "disabled" });
  const updated = await setAccountStatus(tx, user, "disabled");
  const removed = revocation(await revokeUserCredentials(tx, user.id, { consents: true }));
  Object.assign(draft.detail, { previousStatus: effectiveStatus(user), ...removed });
  return { user: updated, removed };
}

// Signed out everywhere, the account left as it is: its status, password,
// passkeys and consents stay.
export async function signOutAccount(tx: Tx, ref: string, draft: AuditDraft, guard: AccountGuard = none) {
  const user = await lockUser(tx, ref, draft);
  guard({ user, after: heldBy(user) });
  const removed = revocation(await revokeUserCredentials(tx, user.id));
  Object.assign(draft.detail, removed);
  return { user, removed };
}

// A request in flight during a disable can commit a credential after it.
// Nothing legitimate is created while a user is not active, so enable signs such
// a user out again before they become usable. Enabling an active user removes
// nothing. A user is not active while either status is not.
export async function enableAccount(tx: Tx, ref: string, draft: AuditDraft, guard: AccountGuard = none) {
  const user = await lockUser(tx, ref, draft);
  guard({ user, after: heldBy(user) });
  const updated = await setAccountStatus(tx, user, "active");
  const counts =
    effectiveStatus(user) === "active" ? NOTHING_REVOKED : await revokeUserCredentials(tx, user.id);
  const removed = revocation(counts);
  Object.assign(draft.detail, { previousStatus: effectiveStatus(user), ...removed });
  return { user: updated, removed };
}

// A change of roles. lockFirst: whether the change can take the owner role
// away or create the first owner, so it needs the owner lock.
export async function changeRoles(
  tx: Tx,
  ref: string,
  draft: AuditDraft,
  change: (held: string[]) => string[],
  lockFirst: boolean,
  guard: AccountGuard = none,
): Promise<UserRecord> {
  if (lockFirst) await lockOwners(tx);
  const held = await lockUser(tx, ref, draft);
  const after = change(held.roles);
  guard({ user: held, after: { roles: after, extraScopes: held.extraScopes ?? [] } });
  await keepAnOwner(tx, held.id, standing(held), { roles: after, status: effectiveStatus(held) });
  Object.assign(draft.detail, { before: held.roles, after });
  return updateUser(tx, held.id, { roles: after });
}

// A change of the stored extra scopes. granted: the catalog names the change
// adds, checked as grantable first.
export async function changeExtraScopes(
  tx: Tx,
  ref: string,
  draft: AuditDraft,
  change: (before: string[]) => string[],
  granted: { scopes: readonly Scope[]; allowPrivileged: boolean },
  guard: AccountGuard = none,
): Promise<UserRecord> {
  const held = await lockUser(tx, ref, draft);
  assertGrantable(granted.scopes, granted.allowPrivileged);
  const before = held.extraScopes ?? [];
  const after = change(before);
  guard({ user: held, after: { roles: held.roles, extraScopes: after } });
  Object.assign(draft.detail, { before, after });
  return updateUser(tx, held.id, { extraScopes: after });
}

// The user's password, hashed as better-auth hashes it, on every credential
// row of the user (sign-in reads any), or on a new one. True when it made one.
// given: a hash made before the transaction (hashPassword), so a redemption
// holds no lock while it hashes.
export async function writePassword(
  tx: Tx,
  config: Config,
  userId: string,
  password: string | { hash: string },
) {
  const ctx = await authOn(tx, config).$context;
  const hash = typeof password === "string" ? await hashNewPassword(ctx, password) : password.hash;
  // By row id: sign-in reads any credential row of the user.
  const rows = await tx
    .select({ id: accountTable.id })
    .from(accountTable)
    .where(and(eq(accountTable.userId, userId), eq(accountTable.providerId, "credential")));
  for (const row of rows) await ctx.internalAdapter.updateAccount(row.id, { password: hash });
  if (!rows.length) {
    await ctx.internalAdapter.linkAccount({
      userId,
      providerId: "credential",
      accountId: userId,
      password: hash,
    });
  }
  return !rows.length;
}

export async function hashPassword(db: Db, config: Config, password: string): Promise<{ hash: string }> {
  return { hash: await hashNewPassword(await authOn(db, config).$context, password) };
}

// A new password, and a sign-out everywhere (consents stay). password
// undefined: the user was missing when the caller looked before the transaction.
export async function setAccountPassword(
  tx: Tx,
  config: Config,
  ref: string,
  password: string | { hash: string } | undefined,
  draft: AuditDraft,
  guard: AccountGuard = none,
) {
  const user = await lockUser(tx, ref, draft);
  if (password === undefined) throw failed("the user changed while this ran; run it again");
  guard({ user, after: heldBy(user) });
  const credentialCreated = await writePassword(tx, config, user.id, password);
  const removed = revocation(await revokeUserCredentials(tx, user.id));
  Object.assign(draft.detail, { credentialCreated, ...removed });
  return { user, removed };
}

// A one-time link for a user the caller has locked (lockUser), recorded on the
// draft by its id, purpose and expiry: never its token or URL.
export async function issueAccountLink(
  tx: Tx,
  config: Config,
  user: UserRecord,
  link: { purpose: LinkPurpose; ttlSeconds: number; createdBy: string | null },
  draft: AuditDraft,
): Promise<IssuedLink> {
  const issued = await issueLink(tx, config, { user, ...link });
  Object.assign(draft.detail, {
    purpose: issued.purpose,
    linkId: issued.linkId,
    expiresAt: issued.expiresAt.toISOString(),
  });
  return issued;
}
