import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import type { AppDeps } from "../app.js";
import { session as sessionTable, user as userTable } from "../db/schema/index.js";
import { forbidden, unauthorized } from "../http/problems.js";
import { effectiveScopes, hasScope, type Role, type Scope, scopesEqual } from "./roles.js";

type Base = { userId: string; roles: Role[]; scopes: Scope[]; driverProfileId?: string };
export type Principal =
  | (Base & { kind: "user"; sessionId: string; scopedDown: boolean })
  | (Base & { kind: "apikey"; apiKeyId: string; scopedDown: boolean })
  | (Base & { kind: "agent"; clientId: string; tokenId: string })
  | { kind: "device"; deviceId: string; assetId?: string }
  | { kind: "anonymous" };

export type PrincipalEnv = { Variables: { principal: Principal; username?: string } };

type UserRow = {
  id: string;
  roles: string[];
  extraScopes: string[] | null;
  status: string;
  tokenVersion: number;
};
type SessionRow = { id: string; roles: string[] | null };

export function principalFromUser(
  user: UserRow,
  session: SessionRow,
  driverProfileId: string | null,
): Principal & { kind: "user" } {
  const roles = (session.roles ?? user.roles) as Role[];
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
  narrowed: Scope[] | null,
  driverProfileId: string | null,
): Principal & { kind: "apikey" } {
  const roles = user.roles as Role[];
  const ownerScopes = effectiveScopes(roles, user.extraScopes ?? []);
  const scopes = narrowed ?? ownerScopes;
  return {
    kind: "apikey",
    userId: user.id,
    apiKeyId: keyId,
    roles,
    scopes,
    scopedDown: narrowed !== null && !scopesEqual(narrowed, ownerScopes),
    ...(driverProfileId ? { driverProfileId } : {}),
  };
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
            const narrowed = (verified.key.metadata as { scopes?: Scope[] } | null)?.scopes ?? null;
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
          const sessionRow = await deps.db.query.session.findFirst({
            where: eq(sessionTable.id, s.session.id),
          });
          const userRow = s.user as unknown as UserRow;
          username = (s.user as unknown as { username?: string }).username;
          principal = principalFromUser(
            userRow,
            { id: s.session.id, roles: (sessionRow?.roles as string[] | null) ?? null },
            await deps.driverProfileIdFor(userRow.id),
          );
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

export function assertSelfOrManager(
  p: Principal,
  userId: string,
): asserts p is Exclude<Principal, { kind: "device" } | { kind: "anonymous" }> {
  if (p.kind === "device" || p.kind === "anonymous") throw unauthorized();
  if (p.userId !== userId && !p.scopes.includes("*")) {
    throw forbidden("Only managers may access another user's resources");
  }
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
