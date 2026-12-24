import { and, arrayContains, count, eq, exists, gt, isNull, lt, notExists, or } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { session as sessionTable } from "../db/schema/auth.js";
import { oauthRefreshToken } from "../db/schema/idp.js";
import { findActiveAccount } from "./account.js";
import { companySignInOwed } from "./companySignIn/rule.js";
import { idpNow, setIdpSessionClock } from "./idpClock.js";

// The IdP session: the browser's sign-in at the authorization server, made only
// by its own sign-in (src/idp/signInPlugin.ts) with kind "idp". It is the only
// session there is, never a bearer, and never a /v1 credential. kind is still
// checked wherever a session is read: a row any other code wrote is refused.
//
// Lifetime: idle 30 days, extended at most once a day as it is used, and never
// past 90 days from sign-in. better-auth's own refresh is off on this instance;
// resolveIdpSession extends it, capped, and refuses a session past either limit.

export const IDP_SESSION_KIND = "idp";
export const IDP_SESSION_IDLE_SECONDS = 30 * 24 * 60 * 60;
export const IDP_SESSION_UPDATE_AGE_SECONDS = 24 * 60 * 60;
export const IDP_SESSION_ABSOLUTE_SECONDS = 90 * 24 * 60 * 60;

export { idpNow, setIdpSessionClock };

// The IdP's cookies. On HTTPS each name has the __Host- prefix: Secure, Path=/
// and no Domain, so no other host or path can set or read it. Plain http
// (loopback or a LAN deployment) cannot use the prefix, so the names are bare.
export type IdpCookieNames = { session: string; csrf: string; secure: boolean };

export function idpCookieNames(issuer: string): IdpCookieNames {
  const secure = issuer.startsWith("https://");
  const prefix = secure ? "__Host-" : "";
  return {
    session: `${prefix}olliefms-idp.session_token`,
    csrf: `${prefix}olliefms-idp.csrf`,
    secure,
  };
}

// An IdP cookie being cleared: the same attributes it was set with.
export function clearCookie(name: string, secure: boolean): string {
  return `${name}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

// Reads one cookie's value from a Cookie header, or undefined.
export function readCookie(headers: Headers, name: string): string | undefined {
  const header = headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

// The Cookie header without one cookie: a request forwarded as signed out.
export function withoutCookie(headers: Headers, name: string): Headers {
  const next = new Headers(headers);
  const header = headers.get("cookie");
  if (!header) return next;
  const kept = header
    .split(";")
    .filter((part) => part.split("=")[0]?.trim() !== name)
    .join(";")
    .trim();
  if (kept) next.set("cookie", kept);
  else next.delete("cookie");
  return next;
}

export type IdpSessionRow = {
  id: string;
  userId: string;
  token: string;
  createdAt: Date;
  expiresAt: Date;
};

export type IdpSessionState =
  // No IdP session cookie, or one naming no live session.
  | { state: "none" }
  // A cookie naming a session that may not stand as an IdP session: one whose
  // kind is not "idp" (the database admits none since migration 0029).
  | { state: "refused" }
  // An IdP session whose account (user or principal) is not active.
  | { state: "inactive"; session: IdpSessionRow }
  // One whose person was too long ago at the company's own sign-in server
  // (src/idp/companySignIn/rule.ts): good for signing out only.
  | { state: "owed"; session: IdpSessionRow }
  | { state: "ok"; session: IdpSessionRow };

// better-auth's rule: a refresh token without offline_access renews only while
// the session it came from is there and not idle too long.
const OUTLIVES_SESSION = "offline_access";

// How a user is signed in now. sessions: browsers with a session that still
// stands (resolveIdpSession's rule). signIns: those, and each app
// sign-in (grant) that can still renew its access with a refresh token though
// the session it was made in is over. An app whose session still stands is that session's sign-in,
// not one more. An access token already issued is not seen: it runs out.
export async function liveSignIns(
  db: Db,
  userId: string,
  now = idpNow(),
): Promise<{ sessions: number; signIns: number }> {
  if (await companySignInOwed(db, userId)) return { sessions: 0, signIns: 0 };
  const standing = and(
    gt(sessionTable.expiresAt, now),
    gt(sessionTable.createdAt, new Date(now.getTime() - IDP_SESSION_ABSOLUTE_SECONDS * 1000)),
  );
  const sessions = await db.$count(sessionTable, and(eq(sessionTable.userId, userId), standing));
  const [apps] = await db
    .select({ n: count() })
    .from(oauthRefreshToken)
    .where(
      and(
        eq(oauthRefreshToken.userId, userId),
        // A used token is marked revoked and its successor takes its place.
        isNull(oauthRefreshToken.revoked),
        gt(oauthRefreshToken.expiresAt, now),
        or(
          arrayContains(oauthRefreshToken.scopes, [OUTLIVES_SESSION]),
          // Past the absolute limit only: refused as a session, not yet deleted.
          exists(
            db
              .select({ id: sessionTable.id })
              .from(sessionTable)
              .where(and(eq(sessionTable.id, oauthRefreshToken.sessionId), gt(sessionTable.expiresAt, now))),
          ),
        ),
        notExists(
          db
            .select({ id: sessionTable.id })
            .from(sessionTable)
            .where(and(eq(sessionTable.id, oauthRefreshToken.sessionId), standing)),
        ),
      ),
    );
  return { sessions, signIns: sessions + (apps?.n ?? 0) };
}

type SessionLookup = (headers: Headers) => Promise<{ session: { id: string } } | null>;

// The IdP session the request's cookie names. lookup verifies the cookie's
// signature and finds the row (better-auth's getSession, refresh off).
export async function resolveIdpSession(
  db: Db,
  lookup: SessionLookup,
  headers: Headers,
): Promise<IdpSessionState> {
  const found = await lookup(headers);
  if (!found) return { state: "none" };
  const [row] = await db
    .select({
      id: sessionTable.id,
      userId: sessionTable.userId,
      token: sessionTable.token,
      kind: sessionTable.kind,
      createdAt: sessionTable.createdAt,
      expiresAt: sessionTable.expiresAt,
      updatedAt: sessionTable.updatedAt,
    })
    .from(sessionTable)
    .where(eq(sessionTable.id, found.session.id))
    .limit(1);
  if (!row) return { state: "none" };
  if (row.kind !== IDP_SESSION_KIND) return { state: "refused" };
  const now = idpNow();
  const cap = new Date(row.createdAt.getTime() + IDP_SESSION_ABSOLUTE_SECONDS * 1000);
  if (row.expiresAt <= now || cap <= now) {
    // Past its idle or absolute limit: gone, as an expired session is.
    await db.delete(sessionTable).where(eq(sessionTable.id, row.id));
    return { state: "none" };
  }
  const live = {
    id: row.id,
    userId: row.userId,
    token: row.token,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  };
  if (!(await findActiveAccount(db, row.userId))) return { state: "inactive", session: live };
  // Kept, but no sign-in until its person was at the company's own server again.
  if (await companySignInOwed(db, row.userId)) return { state: "owed", session: live };
  let expiresAt = row.expiresAt;
  // Extended at most once a day, never past the cap.
  if (now.getTime() - row.updatedAt.getTime() >= IDP_SESSION_UPDATE_AGE_SECONDS * 1000) {
    const idle = new Date(now.getTime() + IDP_SESSION_IDLE_SECONDS * 1000);
    expiresAt = idle < cap ? idle : cap;
    await db
      .update(sessionTable)
      .set({ expiresAt, updatedAt: now })
      .where(and(eq(sessionTable.id, row.id), lt(sessionTable.updatedAt, now)));
  }
  return {
    state: "ok",
    session: { id: row.id, userId: row.userId, token: row.token, createdAt: row.createdAt, expiresAt },
  };
}

// For a query: a session that may stand as an IdP session now.
export const usableIdpSession = () =>
  and(
    eq(sessionTable.kind, IDP_SESSION_KIND),
    gt(sessionTable.expiresAt, idpNow()),
    gt(sessionTable.createdAt, new Date(idpNow().getTime() - IDP_SESSION_ABSOLUTE_SECONDS * 1000)),
  );
