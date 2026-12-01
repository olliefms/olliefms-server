import type { Scope } from "../core/auth/scopes.js";
import type { Db } from "../db/client.js";
import type { Auth } from "./betterAuth.js";
import type { Role } from "./roles.js";

export const USERNAME_RE = /^[a-z0-9._-]{3,64}$/;

export type CreateUserInput = {
  username: string;
  password?: string;
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  roles: Role[];
  extraScopes?: Scope[];
};

export async function createUserAccount(auth: Auth, _db: Db, input: CreateUserInput) {
  if (!USERNAME_RE.test(input.username)) {
    throw new Error(`invalid username: ${input.username}`);
  }
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.createUser(
    {
      name: input.displayName ?? input.username,
      email: input.email ?? `${input.username}@local.invalid`,
      emailVerified: input.emailVerified ?? false,
      username: input.username,
      displayUsername: input.username,
      roles: input.roles,
      extraScopes: input.extraScopes ?? [],
      status: "active",
    },
    { method: "admin" },
  );
  if (input.password) {
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await ctx.password.hash(input.password),
    });
  }
  return user;
}
