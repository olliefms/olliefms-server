import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { username } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { passkey as passkeyTable } from "../db/schema/auth.js";
import * as schema from "../db/schema/index.js";
import { USERNAME_KEY_MAX } from "./accountLimit.js";

// The account store: better-auth's adapter over the user and account tables,
// for creating users and setting passwords in the hash format and length
// limits better-auth has always used. It is never mounted and its handler is
// never called: it serves no route and makes no session. A session written
// through it has no kind, which the database refuses, so it fails closed.
// Sign-in, sessions and passkeys belong to the authorization server at /idp
// (src/idp/authServer.ts).
//
// quiet turns better-auth's own logging off, for a caller that controls what is
// printed. The server leaves it on.
export function createAccountStore(db: Db | Tx, config: Config, options: { quiet?: boolean } = {}) {
  return betterAuth({
    logger: { disabled: options.quiet ?? false },
    baseURL: config.publicBaseUrl,
    secret: config.authSecret,
    rateLimit: { enabled: false },
    database: drizzleAdapter(db, { provider: "pg", schema }),
    // Only the hash format and length limits matter: no route is mounted.
    emailAndPassword: { enabled: true, disableSignUp: true, requireEmailVerification: false },
    user: {
      additionalFields: {
        roles: { type: "string[]", required: false, defaultValue: [], input: false },
        extraScopes: { type: "string[]", required: false, defaultValue: [], input: false },
        status: { type: "string", required: true, defaultValue: "active", input: false },
      },
    },
    plugins: [
      // The adapter must know username and displayUsername.
      username({
        minUsernameLength: 3,
        maxUsernameLength: USERNAME_KEY_MAX,
        usernameValidator: (u) => /^[a-z0-9._-]+$/.test(u),
      }),
    ],
    advanced: { database: { generateId: false } },
  });
}
export type AccountStore = ReturnType<typeof createAccountStore>;

// A credential id is one passkey (a unique index since migration 0025): the
// enrolment link refuses one already registered, to anyone, before the insert.
export async function passkeyRegistered(db: Db, credentialId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: passkeyTable.id })
    .from(passkeyTable)
    .where(eq(passkeyTable.credentialID, credentialId))
    .limit(1);
  return row !== undefined;
}
