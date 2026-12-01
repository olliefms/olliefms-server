import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../app.js";
import { toWire } from "../core/auth/prefix.js";
import { covers, hasScope, type Scope } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  session as sessionTable,
  user as userTable,
} from "../db/schema/index.js";
import { forbidden, unauthorized } from "../http/problems.js";
import { coveredScopes, entitledScopes, scopesEqual } from "./roles.js";

// scopes is what the caller holds now. A principal with none is still signed in.
type Base = { userId: string; scopes: Scope[]; driverProfileId?: string };
export type Principal =
  | (Base & { kind: "user"; sessionId: string; scopedDown: boolean })
  | (Base & { kind: "apikey"; apiKeyId: string; scopedDown: boolean })
  // Reserved for the signed-device phase (RFC 9421 signed requests).
  | { kind: "device"; deviceId: string; assetId?: string }
  | { kind: "anonymous" };

// What /v1/me reports about a signed-in caller besides the principal. expiresAt is
// that of the session or API key presented, and null for a key that does not expire.
export type Caller = { username: string | null; name: string; expiresAt: Date | null };

// resolvePrincipal sets all three. caller is absent for an anonymous request.
export type PrincipalEnv = { Variables: { principal: Principal; caller?: Caller; scopePrefix: string } };

type UserRow = {
  id: string;
  roles: string[];
  extraScopes: string[] | null;
  status: string;
};
// scopes is the list a narrowed sign-in asked for, or null for a session that
// was not narrowed.
type SessionRow = { id: string; scopes: string[] | null };

export function principalFromUser(
  user: UserRow,
  session: SessionRow,
  driverProfileId: string | null,
): Principal & { kind: "user" } {
  const entitled = entitledScopes(user.roles, user.extraScopes ?? []);
  return {
    kind: "user",
    userId: user.id,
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

export function principalFromApiKey(
  user: UserRow,
  keyId: string,
  narrowed: string[] | null,
  driverProfileId: string | null,
): Principal & { kind: "apikey" } {
  const ownerScopes = entitledScopes(user.roles, user.extraScopes ?? []);
  // A stored wildcard or unknown name grants nothing, whatever the owner holds.
  const scopes = narrowed ? coveredScopes(ownerScopes, narrowed) : ownerScopes;
  return {
    kind: "apikey",
    userId: user.id,
    apiKeyId: keyId,
    scopes,
    scopedDown: narrowed !== null && !scopesEqual(scopes, ownerScopes),
    ...(driverProfileId ? { driverProfileId } : {}),
  };
}

// The scope list in an API key's metadata, or null for a key that names none.
function keyScopes(metadata: unknown): string[] | null {
  return (metadata as { scopes?: string[] } | null)?.scopes ?? null;
}

// The device row, not a cached session. A revoke that has committed is visible
// on the next request even when the session row is still there.
export async function sessionDeviceId(db: Db, sessionId: string): Promise<string | null> {
  const [row] = await db
    .select({ deviceSessionId: sessionTable.deviceSessionId })
    .from(sessionTable)
    .where(eq(sessionTable.id, sessionId));
  return row?.deviceSessionId ?? null;
}

export async function sessionDeviceBound(db: Db, sessionId: string): Promise<boolean> {
  return (await sessionDeviceId(db, sessionId)) != null;
}

export async function sessionDeviceRevoked(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({
      deviceSessionId: sessionTable.deviceSessionId,
      deviceId: deviceSessions.id,
      revokedAt: deviceSessions.revokedAt,
    })
    .from(sessionTable)
    .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
    .where(eq(sessionTable.id, sessionId));
  if (!row?.deviceSessionId) return false;
  return !row.deviceId || row.revokedAt !== null;
}

// The scopes an open stream's session holds now, or null when it is not live: a
// missing or expired session, a revoked device, or a user who is not active.
async function currentSessionScopes(db: Db, sessionId: string): Promise<Scope[] | null> {
  const [row] = await db
    .select({
      userId: userTable.id,
      roles: userTable.roles,
      extraScopes: userTable.extraScopes,
      status: userTable.status,
      scopes: sessionTable.scopes,
    })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
    .where(
      and(
        eq(sessionTable.id, sessionId),
        eq(userTable.status, "active"),
        gt(sessionTable.expiresAt, new Date()),
        or(
          isNull(sessionTable.deviceSessionId),
          and(isNotNull(deviceSessions.id), isNull(deviceSessions.revokedAt)),
        ),
      ),
    )
    .limit(1);
  if (!row) return null;
  return principalFromUser(
    { id: row.userId, roles: row.roles, extraScopes: row.extraScopes, status: row.status },
    { id: sessionId, scopes: row.scopes },
    null,
  ).scopes;
}

// The column holds the metadata as JSON text. Older better-auth versions encoded
// it twice, which verifyApiKey still reads. Text that does not parse throws, and
// the caller treats that as not live.
function storedMetadata(text: string | null): unknown {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  return typeof value === "string" ? JSON.parse(value) : value;
}

// The same for an API key: null for a missing, disabled or expired key, or an
// owner who is not active.
async function currentApiKeyScopes(db: Db, keyId: string): Promise<Scope[] | null> {
  const [row] = await db
    .select({
      userId: userTable.id,
      roles: userTable.roles,
      extraScopes: userTable.extraScopes,
      status: userTable.status,
      metadata: apikeyTable.metadata,
    })
    .from(apikeyTable)
    .innerJoin(userTable, sql`${userTable.id} = ${apikeyTable.referenceId}::uuid`)
    .where(
      and(
        eq(apikeyTable.id, keyId),
        eq(userTable.status, "active"),
        or(isNull(apikeyTable.enabled), eq(apikeyTable.enabled, true)),
        or(isNull(apikeyTable.expiresAt), gt(apikeyTable.expiresAt, new Date())),
      ),
    )
    .limit(1);
  if (!row) return null;
  return principalFromApiKey(
    { id: row.userId, roles: row.roles, extraScopes: row.extraScopes, status: row.status },
    keyId,
    keyScopes(storedMetadata(row.metadata)),
    null,
  ).scopes;
}

// One indexed read for an open SSE stream. Session id and API-key id are
// primary keys; the user and device joins are primary keys too. A stream stays
// open only while its credential is live and still holds every scope the stream
// opened with, because events are filtered with that first principal. Callers
// check this on the heartbeat, not per event.
export async function streamPrincipalLive(db: Db, principal: Principal): Promise<boolean> {
  if (principal.kind !== "user" && principal.kind !== "apikey") return false;
  const current =
    principal.kind === "user"
      ? await currentSessionScopes(db, principal.sessionId)
      : await currentApiKeyScopes(db, principal.apiKeyId);
  return current !== null && principal.scopes.every((scope) => hasScope(current, scope));
}

// get-session reads better-auth's user payload and would otherwise return a
// disabled account. The signed-out body is the same one a revoked device gets.
export async function sessionUserInactive(db: Db, sessionId: string): Promise<boolean> {
  const [row] = await db
    .select({ status: userTable.status })
    .from(sessionTable)
    .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
    .where(eq(sessionTable.id, sessionId));
  return row?.status !== "active";
}

export function resolvePrincipal(deps: AppDeps) {
  return createMiddleware<PrincipalEnv>(async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    let principal: Principal = { kind: "anonymous" };
    let caller: Caller | undefined;
    try {
      if (header.startsWith("Bearer olld_")) {
        const verified = await deps.auth.api.verifyApiKey({ body: { key: header.slice(7) } });
        if (verified.valid && verified.key) {
          const row = await deps.db.query.user.findFirst({
            where: eq(userTable.id, verified.key.referenceId),
          });
          if (row?.status === "active") {
            const userRow = row as unknown as UserRow;
            const narrowed = keyScopes(verified.key.metadata);
            caller = { username: row.username, name: row.name, expiresAt: verified.key.expiresAt };
            principal = principalFromApiKey(
              userRow,
              verified.key.id,
              narrowed,
              await deps.driverProfileIdFor(userRow.id),
            );
          }
        }
      } else {
        const s = await deps.auth.api.getSession({ headers: c.req.raw.headers });
        if (s && (s.user as UserRow).status === "active") {
          const [row] = await deps.db
            .select({
              scopes: sessionTable.scopes,
              // The row, so an expiry getSession has just extended is the one reported.
              expiresAt: sessionTable.expiresAt,
              deviceSessionId: sessionTable.deviceSessionId,
              deviceId: deviceSessions.id,
              revokedAt: deviceSessions.revokedAt,
            })
            .from(sessionTable)
            .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
            .where(eq(sessionTable.id, s.session.id));
          const deviceRevoked = !!row?.deviceSessionId && (!row.deviceId || row.revokedAt !== null);
          if (row && !deviceRevoked) {
            const userRow = s.user as unknown as UserRow;
            const { username } = s.user as unknown as { username?: string | null };
            caller = { username: username ?? null, name: s.user.name, expiresAt: row.expiresAt };
            principal = principalFromUser(
              userRow,
              // Read from the row, not from the session better-auth returned.
              { id: s.session.id, scopes: row.scopes },
              await deps.driverProfileIdFor(userRow.id),
            );
          }
        }
      }
    } catch (err) {
      console.error(err);
      principal = { kind: "anonymous" };
      caller = undefined;
    }
    c.set("principal", principal);
    c.set("scopePrefix", deps.config.scopePrefix);
    if (caller) c.set("caller", caller);
    return next();
  });
}

export const requireUser = () =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous" || p.kind === "device") throw unauthorized("Sign in required");
    return next();
  });

export const requireScope = (scope: Scope) =>
  createMiddleware<PrincipalEnv>(async (c, next) => {
    const p = c.get("principal");
    if (p.kind === "anonymous" || p.kind === "device") throw unauthorized("Sign in required");
    if (!covers(p.scopes, scope)) {
      throw forbidden(`Requires scope ${toWire(scope, c.get("scopePrefix"))}`);
    }
    return next();
  });
