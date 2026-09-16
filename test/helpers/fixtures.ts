import type { Role } from "../../src/auth/roles.js";
import type { TestApp } from "./app.js";

export async function createUser(
  t: TestApp,
  u: { username: string; password: string; roles: Role[]; email?: string },
) {
  const res = await t.auth.api.signUpEmail({
    body: {
      name: u.username,
      email: u.email ?? `${u.username}@example.test`,
      password: u.password,
      username: u.username,
      roles: u.roles,
    },
  });
  return res.user;
}

export async function signInAs(t: TestApp, username: string, password: string, roles?: Role[]) {
  const res = await t.app.request("/v1/auth/sign-in", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password, roles }),
  });
  if (res.status !== 200) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { token: string };
  return { token: body.token, headers: { authorization: `Bearer ${body.token}` } };
}
