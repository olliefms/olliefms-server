import { and, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../app.js";
import { hasScope, isScope, type Scope } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import {
  apikey as apikeyTable,
  deviceSessions,
  session as sessionTable,
  user as userTable,
} from "../db/schema/index.js";
import { forbidden, unauthorized } from "../http/problems.js";
import { effectiveScopes, type Role, scopesEqual } from "./roles.js";

type Base = { userId: string; roles: Role[]; scopes: Scope[]; driverProfileId?: string };
export type Principal =
  | (Base & { kind: "user"; sessionId: string; scopedDown: boolean })
  | (Base & { kind: "apikey"; apiKeyId: string; scopedDown: boolean })
  // Reserved for the signed-device phase (RFC 9421 signed requests).
  | { kind: "device"; deviceId: string; assetId?: string }
  | { kind: "anonymous" };

export type PrincipalEnv = { Variables: { principal: Principal; username?: string } };

type UserRow = {
  id: string;
  roles: string[];
  extraScopes: string[] | null;
  status: string;
};
type SessionRow = { id: string; roles: string[] | null };

export function principalFromUser(
  user: UserRow,
  session: SessionRow,
  driverProfileId: string | null,
): Principal {
  const roles = (session.roles ? session.roles.filter((r) => user.roles.includes(r)) : user.roles) as Role[];
  if (roles.length === 0) return { kind: "anonymous" };
  return {
    kind: "user",
    userId: user.id,
    sessionId: session.id,
    roles,
    scopes: effectiveScopes(roles, user.extraScopes ?? []),
    scopedDown: session.roles !== null,
    ...(driverProfileId ? { driverProfileId } : {}),
  };
}

export function principalFromApiKey(
  user: UserRow,
  keyId: string,
  narrowed: string[] | null,
  driverProfileId: string | null,
): Principal & { kind: "apikey" } {
  const roles = user.roles as Role[];
  const ownerScopes = effectiveScopes(roles, user.extraScopes ?? []);
  // A stored wildcard or unknown name grants nothing, whatever the owner holds.
  const scopes = narrowed
    ? narrowed.filter((s): s is Scope => isScope(s) && hasScope(ownerScopes, s))
    : ownerScopes;
  return {
    kind: "apikey",
    userId: user.id,
    apiKeyId: keyId,
    roles,
    scopes,
    scopedDown: narrowed !== null && !scopesEqual(scopes, ownerScopes),
    ...(driverProfileId ? { driverProfileId } : {}),
  };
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

// One indexed read for an open SSE stream. Session id and API-key id are
// primary keys; the user and device joins are primary keys too. A missing
// session, a revoked device, a deleted key, or a user who is not active all
// come back as not live. Callers check this on the heartbeat, not per event.
export async function streamPrincipalLive(db: Db, principal: Principal): Promise<boolean> {
  if (principal.kind === "user") {
    const [row] = await db
      .select({ id: sessionTable.id })
      .from(sessionTable)
      .innerJoin(userTable, eq(userTable.id, sessionTable.userId))
      .leftJoin(deviceSessions, eq(deviceSessions.id, sessionTable.deviceSessionId))
      .where(
        and(
          eq(sessionTable.id, principal.sessionId),
          eq(userTable.status, "active"),
          gt(sessionTable.expiresAt, new Date()),
          or(
            isNull(sessionTable.deviceSessionId),
            and(isNotNull(deviceSessions.id), isNull(deviceSessions.revokedAt)),
          ),
        ),
      )
      .limit(1);
    return row !== undefined;
  }
  if (principal.kind === "apikey") {
    const [row] = await db
      .select({ id: apikeyTable.id })
      .from(apikeyTable)
      .innerJoin(userTable, sql`${userTable.id} = ${apikeyTable.referenceId}::uuid`)
      .where(
        and(
          eq(apikeyTable.id, principal.apiKeyId),
          eq(userTable.status, "active"),
          or(isNull(apikeyTable.enabled), eq(apikeyTable.enabled, true)),
          or(isNull(apikeyTable.expiresAt), gt(apikeyTable.expiresAt, new Date())),
        ),
      )
      .limit(1);
    return row !== undefined;
  }
  return false;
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
    let username: string | undefined;
    try {
      if (header.startsWith("Bearer olld_")) {
        const verified = await deps.auth.api.verifyApiKey({ body: { key: header.slice(7) } });
        if (verified.valid && verified.key) {
          const row = await deps.db.query.user.findFirst({
            where: eq(userTable.id, verified.key.referenceId),
          });
          if (row?.status === "active") {
            const userRow = row as unknown as UserRow;
            const narrowed = (verified.key.metadata as { scopes?: string[] } | null)?.scopes ?? null;
            username = (row as unknown as { username?: string }).username;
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
              roles: sessionTable.roles,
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
            username = (s.user as unknown as { username?: string }).username;
            principal = principalFromUser(
              userRow,
              { id: s.session.id, roles: (row.roles as string[] | null) ?? null },
              await deps.driverProfileIdFor(userRow.id),
            );
          }
        }
      }
    } catch (err) {
      console.error(err);
      principal = { kind: "anonymous" };
      username = undefined;
    }
    c.set("principal", principal);
    if (username) c.set("username", username);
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
    if (!hasScope(p.scopes, scope)) throw forbidden(`Requires scope ${scope}`);
    return next();
  });
