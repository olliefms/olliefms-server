import { APIError } from "better-auth";
import { eq, sql } from "drizzle-orm";
import { createAuth } from "../../auth/betterAuth.js";
import type { RevokedCounts } from "../../auth/deviceSessions.js";
import { describeRevoked } from "../../auth/revokeUser.js";
import { type CreateUserInput, createUserAccount } from "../../auth/users.js";
import type { Config } from "../../config.js";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../core/auth/directory.js";
import type { Db, Tx } from "../../db/client.js";
import { apikey as apikeyTable, type PrincipalStatus, user as userTable } from "../../db/schema/index.js";
import type { AuditDraft } from "../audit.js";
import { errorChain, failed, notFound, refused } from "../errors.js";
import type { UserRecord } from "../output.js";
import { UUID_RE } from "./args.js";

// Named columns only, so a new column is not shown by default.
export const USER_COLUMNS = {
  id: userTable.id,
  username: userTable.username,
  name: userTable.name,
  email: userTable.email,
  emailVerified: userTable.emailVerified,
  roles: userTable.roles,
  extraScopes: userTable.extraScopes,
  status: userTable.status,
  createdAt: userTable.createdAt,
  updatedAt: userTable.updatedAt,
};

// An id first, then a username, with the user's principal. With lock, both rows
// are held until commit, the user's first, so two commands cannot overwrite each
// other's change. "no key update" still lets a sign-in or unlock insert rows that
// reference the user, which a full row lock would block while this transaction
// waits for that unlock's device.
export async function findUser(
  store: Db | Tx,
  ref: string,
  options: { lock?: boolean } = {},
): Promise<UserRecord | undefined> {
  const conditions = [
    ...(UUID_RE.test(ref) ? [eq(userTable.id, ref.toLowerCase())] : []),
    eq(userTable.username, ref),
  ];
  for (const condition of conditions) {
    const query = store.select(USER_COLUMNS).from(userTable).where(condition).limit(1);
    const [row] = options.lock ? await query.for("no key update") : await query;
    if (!row) continue;
    const principal = await findPrincipalBySubject(store, BUILTIN_ISSUER, row.id, options);
    return { ...row, principalId: principal?.id ?? null, principalStatus: principal?.status ?? null };
  }
  return undefined;
}

const noSuchUser = () => notFound("user-not-found", "no such user");

export async function requireUser(db: Db, ref: string): Promise<UserRecord> {
  const user = await findUser(db, ref);
  if (!user) throw noSuchUser();
  return user;
}

// The typed reference is recorded for a missing user only if it is an id.
// Anything else may be a secret typed in the wrong place.
export function userDraft(ref: string, detail: Record<string, unknown> = {}): AuditDraft {
  return { target: UUID_RE.test(ref) ? ref : null, detail };
}

// The user a mutating command changes, locked, and recorded on its audit draft.
export async function lockUser(tx: Tx, ref: string, draft: AuditDraft): Promise<UserRecord> {
  const user = await findUser(tx, ref, { lock: true });
  if (!user) throw noSuchUser();
  draft.target = user.id;
  draft.detail.userId = user.id;
  draft.detail.username = user.username;
  return user;
}

export async function updateUser(
  tx: Tx,
  id: string,
  change: Partial<{ roles: string[]; extraScopes: string[]; status: string }>,
): Promise<UserRecord> {
  await tx.update(userTable).set(change).where(eq(userTable.id, id));
  const user = await findUser(tx, id);
  if (!user) throw noSuchUser();
  return user;
}

// Writes the user's status and its principal's, in that order. The caller holds
// both rows, from lockUser.
export async function setAccountStatus(tx: Tx, user: UserRecord, status: PrincipalStatus) {
  if (user.principalId === null) {
    throw failed("this user has no principal; the database was changed outside olliefms");
  }
  const updated = await updateUser(tx, user.id, { status });
  await setStatus(tx, user.principalId, status);
  return { ...updated, principalStatus: status };
}

const usernameTaken = () => refused("username-taken", "that username is already taken");
const emailTaken = () => refused("email-taken", "that email address belongs to another user");

// A user another transaction committed between the checks and the insert.
function duplicate(err: unknown): unknown {
  if (err instanceof APIError && err.body?.code === "USERNAME_IS_ALREADY_TAKEN") return usernameTaken();
  const violation = errorChain(err).find((e) => e.code === "23505");
  if (violation?.constraint === "user_username_unique") return usernameTaken();
  if (violation?.constraint === "user_email_unique") return emailTaken();
  return err;
}

// better-auth bound to the transaction, so its field defaults and hash format
// apply and every row it writes commits or rolls back with the audit row. Quiet:
// its log lines would bypass the presenter.
export const authOn = (store: Db | Tx, config: Config) => createAuth(store, config, { quiet: true });

export async function createAccount(tx: Tx, config: Config, input: CreateUserInput): Promise<UserRecord> {
  const taken = async (condition: ReturnType<typeof eq>) =>
    (await tx.select({ id: userTable.id }).from(userTable).where(condition).limit(1)).length > 0;
  if (await taken(eq(userTable.username, input.username))) throw usernameTaken();
  if (input.email && (await taken(sql`lower(${userTable.email}) = ${input.email.toLowerCase()}`))) {
    throw emailTaken();
  }
  const created = await createUserAccount(tx, config, input).catch((err: unknown) => {
    throw duplicate(err);
  });
  const user = await findUser(tx, created.id);
  if (!user) throw new Error("the new user is missing");
  return user;
}

export async function passwordLimits(db: Db, config: Config) {
  return (await authOn(db, config).$context).password.config;
}

export const signInWarnings = (config: Config): string[] =>
  config.authLocalSignIn
    ? []
    : ["AUTH_LOCAL_SIGNIN is false: the password is stored but cannot be used to sign in"];

export async function apiKeyCount(store: Db | Tx, userId: string): Promise<number> {
  return store.$count(apikeyTable, eq(apikeyTable.referenceId, userId));
}

export type Revocation = {
  revoked: { sessions: number; deviceSessions: number; passkeys: number; apiKeys: number };
  apiKeysRemaining: number;
};

// What a sign-out-everywhere removed, and the API keys it left in place.
export async function revocation(tx: Tx, userId: string, counts: RevokedCounts): Promise<Revocation> {
  return { revoked: describeRevoked(counts), apiKeysRemaining: await apiKeyCount(tx, userId) };
}

// refusedWhile says why keys do not work when status is not active.
export const apiKeyLine = (count: number, status: string, refusedWhile = "the user is not active") =>
  `API keys remaining: ${count}${
    count === 0 ? "" : status === "active" ? " (still usable)" : ` (refused while ${refusedWhile})`
  }`;

export const revocationLines = (
  { revoked, apiKeysRemaining }: Revocation,
  status: string,
  refusedWhile?: string,
) => [
  `sessions removed: ${revoked.sessions}`,
  `device sessions revoked: ${revoked.deviceSessions}`,
  `passkeys removed with revoked devices: ${revoked.passkeys}`,
  `API keys removed with revoked devices: ${revoked.apiKeys}`,
  apiKeyLine(apiKeysRemaining, status, refusedWhile),
];
