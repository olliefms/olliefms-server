import type { Role } from "../../src/auth/roles.js";
import { createUserAccount } from "../../src/auth/users.js";
import { DEFAULT_SCOPE_PREFIX, toWire } from "../../src/core/auth/prefix.js";
import type { Scope } from "../../src/core/auth/scopes.js";
import { from, type TestApp } from "./app.js";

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

export async function signInAs(t: TestApp, username: string, password: string, scopes?: Scope[]) {
  const res = await t.app.request(
    "/v1/auth/sign-in",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password, scopes }),
    },
    from("127.0.0.1"),
  );
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { token: string };
  return { token: body.token, headers: { authorization: `Bearer ${body.token}` } };
}
