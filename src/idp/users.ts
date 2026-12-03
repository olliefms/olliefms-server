import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import { createBuiltinPrincipal, type Scope } from "../core/auth/public.js";
import type { Tx } from "../db/client.js";
import { user as userTable } from "../db/schema/auth.js";
import { createAccountStore } from "./accountStore.js";
import { hashNewPassword } from "./passwordWork.js";
import type { Role } from "./roles.js";

export const USERNAME_RE = /^[a-z0-9._-]{3,64}$/;

export type CreateUserInput = {
  username: string;
  // A password, or its hash made beforehand (hashPassword) so no lock is held
  // while it is made.
  password?: string | { hash: string };
  email?: string;
  emailVerified?: boolean;
  displayName?: string;
  roles: Role[];
  extraScopes?: Scope[];
};

// The only way a user is created. The user, its password and its principal commit
// together in the caller's transaction, and the database refuses a user without a
// principal.
export async function createUserAccount(tx: Tx, config: Config, input: CreateUserInput) {
  if (!USERNAME_RE.test(input.username)) {
    throw new Error(`invalid username: ${input.username}`);
  }
  // better-auth bound to the transaction, so its field defaults and hash format
  // apply. Quiet: its log lines would bypass the CLI's presenter.
  const ctx = await createAccountStore(tx, config, { quiet: true }).$context;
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
      password:
        typeof input.password === "string" ? await hashNewPassword(ctx, input.password) : input.password.hash,
    });
  }
  // From the stored row, so the principal gets the values the user got.
  const [stored] = await tx.select().from(userTable).where(eq(userTable.id, user.id));
  if (!stored) throw new Error("the new user is missing");
  await createBuiltinPrincipal(tx, stored);
  return user;
}
