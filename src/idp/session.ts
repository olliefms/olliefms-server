import { and, eq, gt, inArray, ne } from "drizzle-orm";
import {
  builtinPrincipalOf,
  type Caller,
  hasScope,
  type Scope,
  type UserPrincipal,
} from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { session as sessionTable, user as userTable } from "../db/schema/auth.js";
import { principal as principalTable } from "../db/schema/index.js";
import { accountActive } from "./account.js";
import type { Auth } from "./betterAuth.js";
import { LEGACY_SESSION_KIND } from "./idpSession.js";
import { coveredScopes, entitledScopes } from "./roles.js";

// The built-in sessions: what a session bearer or cookie resolves to, and
// whether an open stream's session is still live. The core reaches these
// through BuiltinAccounts.

// An active account: the user, and the principal it resolves to.
type AccountRow = {
  id: string;
  roles: string[];
  extraScopes: string[] | null;
  principalId: string;
  displayName: string;
};
// scopes is the list a narrowed sign-in asked for, or null for a session that
// was not narrowed.
type SessionRow = { id: string; scopes: string[] | null };

const identityOf = (account: AccountRow) => ({
  principalId: account.principalId,
  label: "user" as const,
  displayName: account.displayName,
  userId: account.id,
});

export function principalFromUser(
  account: AccountRow,
  session: SessionRow,
  driverProfileId: string | null,
): UserPrincipal {
  const entitled = entitledScopes(account.roles, account.extraScopes ?? []);
  return {
    kind: "user",
    ...identityOf(account),
    sessionId: session.id,
    // Recomputed on every resolve, so a demotion reaches a narrowed session too.
    // An empty list is a narrowed session with nothing, not an unrestricted one.
    scopes: session.scopes === null ? entitled : coveredScopes(entitled, session.scopes),
    // From the column, never from comparing sets: a session narrowed to the whole
    // entitlement stays narrowed.
    scopedDown: session.scopes !== null,
    ...(driverProfileId ? { driverProfileId } : {}),
  };
}

// The columns of an AccountRow, for a query that joins the user to its principal.
const ACCOUNT_COLUMNS = {
  id: userTable.id,
  roles: userTable.roles,
  extraScopes: userTable.extraScopes,
  principalId: principalTable.id,
  displayName: principalTable.displayName,
};

// The scopes an open stream's session holds now, or null when it is not live: a
// missing or expired session, or a user or principal that is not active.
async function currentSessionScopes(db: Db, sessionId: string): Promise<Scope[] | null> {
  const [row] = await db
    .select({ ...ACCOUNT_COLUMNS, scopes: sessionTable.scopes })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(
      and(
        eq(sessionTable.id, sessionId),
        eq(sessionTable.kind, LEGACY_SESSION_KIND),
        accountActive,
        gt(sessionTable.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (!row) return null;
  return principalFromUser(row, { id: sessionId, scopes: row.scopes }, null).scopes;
}

// One indexed read for an open SSE stream. The session id is a primary key, as
// is the user join, and the principal join uses the unique (issuer, subject)
// index. The stream stays open only while its session is live and still holds
// every scope the stream opened with.
export async function sessionLive(db: Db, principal: UserPrincipal): Promise<boolean> {
  const current = await currentSessionScopes(db, principal.sessionId);
  return current !== null && principal.scopes.every((scope) => hasScope(current, scope));
}

// get-session reads better-auth's user payload and would otherwise return a
// disabled account. The signed-out body is the same one a revoked device gets.
export async function sessionUserInactive(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    .where(and(eq(sessionTable.id, sessionId), accountActive));
  return row === undefined;
}

// The session tokens a request offers the legacy instance: a bearer (raw, or
// token.signature as the bearer plugin accepts it) and every legacy session
// cookie, each read as better-call reads a cookie (trimmed, one pair of
// surrounding quotes removed, percent-decoded). better-call keeps the first
// of a repeated name; every occurrence is taken here, so whichever the library
// would use is among them. Unverified: they are only looked up, to refuse.
function offeredTokens(headers: Headers): string[] {
  const raw: string[] = [];
  const authorization = headers.get("authorization") ?? "";
  if (authorization.slice(0, 7).toLowerCase() === "bearer ") raw.push(authorization.slice(7).trim());
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (!part.slice(0, eq).trim().endsWith("better-auth.session_token")) continue;
    let value = part.slice(eq + 1).trim();
    if (value.codePointAt(0) === 34) value = value.slice(1, -1);
    raw.push(value);
  }
  const tokens = raw.map((value) => {
    let decoded = value;
    try {
      decoded = decodeURIComponent(value);
    } catch {}
    return decoded.split(".")[0] ?? "";
  });
  return [...new Set(tokens.filter((token) => token !== "" && token.length <= 256))];
}

// Whether the request offers the token of a session the legacy instance did
// not make (an IdP session). Checked before the legacy instance reads the
// session at all, so it neither returns, extends nor deletes that row: the
// two instances share AUTH_SECRET, so the token's signature would verify.
export async function offersForeignSession(db: Db, headers: Headers): Promise<boolean> {
  const tokens = offeredTokens(headers);
  if (tokens.length === 0) return false;
  const [row] = await db
    .select({ id: sessionTable.id })
    .from(sessionTable)
    .where(and(inArray(sessionTable.token, tokens), ne(sessionTable.kind, LEGACY_SESSION_KIND)))
    .limit(1);
  return row !== undefined;
}

// The session a request carries, as a user principal. Null unless the session,
// its user and the user's principal are all live and active. Errors propagate:
// the core's resolver logs the code and fails closed.
export async function resolveSession(
  db: Db,
  auth: Auth,
  headers: Headers,
  driverProfileIdFor: (principalId: string) => Promise<string | null>,
): Promise<{ principal: UserPrincipal; caller: Caller } | null> {
  if (await offersForeignSession(db, headers)) return null;
  const s = await auth.api.getSession({ headers });
  if (!s) return null;
  // No row unless the user and its principal are both active.
  const [row] = await db
    .select({
      ...ACCOUNT_COLUMNS,
      username: userTable.username,
      scopes: sessionTable.scopes,
      // The row, so an expiry getSession has just extended is the one reported.
      expiresAt: sessionTable.expiresAt,
    })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .innerJoin(principalTable, builtinPrincipalOf(userTable.id))
    // Only a legacy session is a bearer or a /v1 cookie. An IdP session's
    // token verifies here too (the instances share AUTH_SECRET); it is refused.
    .where(and(eq(sessionTable.id, s.session.id), eq(sessionTable.kind, LEGACY_SESSION_KIND), accountActive));
  if (!row) return null;
  const caller = { username: row.username, expiresAt: row.expiresAt };
  const principal = principalFromUser(
    row,
    // Read from the row, not from the session better-auth returned.
    { id: s.session.id, scopes: row.scopes },
    await driverProfileIdFor(row.principalId),
  );
  return { principal, caller };
}

// A credential route reached with no usable credential: whether the request
// carries a session whose account is not active.
export async function inactiveSession(db: Db, auth: Auth, headers: Headers): Promise<boolean> {
  if (await offersForeignSession(db, headers)) return false;
  const session = await auth.api.getSession({ headers });
  if (!session) return false;
  return sessionUserInactive(db, session.session.id);
}
