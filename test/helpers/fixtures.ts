import { DEFAULT_SCOPE_PREFIX, toWire } from "../../src/core/auth/prefix.js";
import type { Scope } from "../../src/core/auth/scopes.js";
import type { Role } from "../../src/idp/roles.js";
import { createUserAccount } from "../../src/idp/users.js";
import type { TestApp } from "./app.js";

// Scope names as a client sees them under the default prefix.
export const onWire = (scopes: readonly Scope[]) => scopes.map((s) => toWire(s, DEFAULT_SCOPE_PREFIX));

export async function createUser(
  t: TestApp,
  u: { username: string; password: string; roles: Role[]; email?: string; extraScopes?: Scope[] },
) {
  return t.db.transaction((tx) =>
    createUserAccount(tx, t.config, {
      username: u.username,
      password: u.password,
      roles: u.roles,
      ...(u.email !== undefined ? { email: u.email } : {}),
      ...(u.extraScopes !== undefined ? { extraScopes: u.extraScopes } : {}),
    }),
  );
}
