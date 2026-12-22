import { and, eq, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Db, Tx } from "../../db/client.js";
import { type PrincipalStatus, principal } from "../../db/schema/index.js";
import { isRealEmail } from "./email.js";

// The principal directory. A principal is identified by (issuer, subject). Rows
// are never deleted.

// The issuer stored for a built-in account, whose subject is the user id as text.
// A stored sentinel, not the issuer's URL: the migration that created the rows
// needed no configuration, and changing the public URL orphans nobody. An OIDC
// issuer is a URL, so none collides with it. It never leaves the server: no
// client, token, CLI output or API response carries it (shownIssuer).
export const BUILTIN_ISSUER = "builtin";

// The issuer of a principal that is linked to nothing: unlinked by the CLI, or
// retired with its service account. Its subject is then its own id.
export const UNLINKED_ISSUER = "unlinked";

// What anything showing an issuer shows. A built-in one has none to show yet.
export const shownIssuer = (issuer: string): string | null => (issuer === BUILTIN_ISSUER ? null : issuer);

// The built-in issuer's URL: IDP_ISSUER in built-in mode. In external mode,
// where no IDP_* setting is allowed, its default, PUBLIC_BASE_URL + /idp.
export const builtinIssuerUrl = (config: { publicBaseUrl: string; idp: { issuer: string } | null }) =>
  config.idp?.issuer ?? `${config.publicBaseUrl}/idp`;

export type PrincipalRecord = typeof principal.$inferSelect;

// The join from a column holding a user id to that account's principal. It reads
// the identity key. Nothing else may assume a user id equals a principal id.
export const builtinPrincipalOf = (userId: AnyPgColumn): SQL =>
  sql`(${principal.issuer} = ${BUILTIN_ISSUER} and ${principal.subject} = ${userId}::text)`;

export async function findPrincipal(store: Db | Tx, id: string): Promise<PrincipalRecord | undefined> {
  const [row] = await store.select().from(principal).where(eq(principal.id, id)).limit(1);
  return row;
}

// With lock, the row is held until commit. A caller that also locks the account's
// user row takes that one first.
export async function findPrincipalBySubject(
  store: Db | Tx,
  issuer: string,
  subject: string,
  options: { lock?: boolean } = {},
): Promise<PrincipalRecord | undefined> {
  const query = store
    .select()
    .from(principal)
    .where(and(eq(principal.issuer, issuer), eq(principal.subject, subject)))
    .limit(1);
  // "no key update" still lets another transaction insert rows that reference it.
  const [row] = options.lock ? await query.for("no key update") : await query;
  return row;
}

export type BuiltinAccount = {
  id: string;
  username: string | null;
  name: string;
  email: string;
  emailVerified: boolean;
};

// For a new built-in account, in the transaction that creates its user. Here and
// in migration 0018, and nowhere else, the principal takes the user's id.
export async function createBuiltinPrincipal(tx: Tx, account: BuiltinAccount): Promise<PrincipalRecord> {
  const real = isRealEmail(account.email);
  const [row] = await tx
    .insert(principal)
    .values({
      id: account.id,
      kind: "user",
      issuer: BUILTIN_ISSUER,
      subject: account.id,
      status: "active",
      displayName: account.name.trim() || account.username || account.id,
      username: account.username,
      name: account.name,
      email: real ? account.email : null,
      emailVerified: real && account.emailVerified,
    })
    .returning();
  if (!row) throw new Error("the new principal is missing");
  return row;
}

// A service account's principal at the built-in issuer, in the transaction that
// registers its client: (builtin, client id), kind service, an id of its own.
// A client id is never a UUID, so it is never taken for a user's subject. A
// pair already held is an error, which rolls the client back.
export async function createServicePrincipal(
  tx: Tx,
  service: { clientId: string; name: string },
): Promise<PrincipalRecord> {
  const [row] = await tx
    .insert(principal)
    .values({
      kind: "service",
      issuer: BUILTIN_ISSUER,
      subject: service.clientId,
      status: "active",
      displayName: service.name,
      name: service.name,
      username: null,
      email: null,
      emailVerified: false,
    })
    .returning();
  if (!row) throw new Error("the new principal is missing");
  return row;
}

// A deleted service account's principal: disabled and unlinked (subject = its
// own id), kept for history. Unlinked, a token its client was issued resolves
// to nobody, and enabling the principal again cannot bring one back; relinking
// to the built-in issuer is refused. Locked first. Undefined when (builtin,
// client id) is not a service principal.
export async function retireServicePrincipal(
  tx: Tx,
  clientId: string,
): Promise<{ before: PrincipalRecord; after: PrincipalRecord } | undefined> {
  const before = await findPrincipalBySubject(tx, BUILTIN_ISSUER, clientId, { lock: true });
  if (before?.kind !== "service") return undefined;
  const [after] = await tx
    .update(principal)
    .set({ status: "disabled", issuer: UNLINKED_ISSUER, subject: before.id, updatedAt: new Date() })
    .where(eq(principal.id, before.id))
    .returning();
  if (!after) throw new Error("the retired principal is missing");
  return { before, after };
}

// How stale last_seen_at may get before a request writes it again.
export const LAST_SEEN_EVERY_MS = 5 * 60 * 1000;

// Records that the principal used its credential just now, at most once every
// LAST_SEEN_EVERY_MS. lastSeenAt is the value the caller read with the row, so
// a request inside that time runs no statement. It never waits for a lock: a
// row someone holds is skipped, and a later request writes it. updated_at
// stays, since being used is not a change to the account.
export async function noteSeen(
  db: Db,
  seen: { principalId: string; lastSeenAt: Date | null },
  now = new Date(),
): Promise<void> {
  const cutoff = new Date(now.getTime() - LAST_SEEN_EVERY_MS);
  if (seen.lastSeenAt !== null && seen.lastSeenAt >= cutoff) return;
  const free = db
    .select({ id: principal.id })
    .from(principal)
    .where(
      and(
        eq(principal.id, seen.principalId),
        or(isNull(principal.lastSeenAt), lt(principal.lastSeenAt, cutoff)),
      ),
    )
    .for("no key update", { skipLocked: true });
  await db
    .update(principal)
    .set({ lastSeenAt: now, updatedAt: sql`${principal.updatedAt}` })
    .where(eq(principal.id, free));
}

// The local kill switch. It deletes no credential: each stops resolving while the
// principal is disabled. It knows nothing about roles, so a caller that can
// disable an owner applies owner protection first. Undefined when there is no
// such principal.
export async function setStatus(
  store: Db | Tx,
  principalId: string,
  status: PrincipalStatus,
): Promise<PrincipalRecord | undefined> {
  const [row] = await store
    .update(principal)
    .set({ status, updatedAt: new Date() })
    .where(eq(principal.id, principalId))
    .returning();
  return row;
}
