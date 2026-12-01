import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError } from "better-auth/api";
import { bearer, username } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { passkey as passkeyTable } from "../db/schema/auth.js";
import * as schema from "../db/schema/index.js";
import { USERNAME_KEY_MAX } from "./accountLimit.js";
import { LEGACY_SESSION_KIND } from "./idpSession.js";

// quiet turns better-auth's own logging off, for a caller that controls what is
// printed. The server leaves it on.
export function createAuth(db: Db, config: Config, options: { quiet?: boolean } = {}) {
  return betterAuth({
    logger: { disabled: options.quiet ?? false },
    basePath: "/v1/auth",
    baseURL: config.publicBaseUrl,
    secret: config.authSecret,
    // Off in every environment. The router limiter keys on one shared address
    // when it cannot see the socket, and its 429s would spend our failure budget.
    rateLimit: { enabled: false },
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: {
      enabled: config.authLocalSignIn,
      disableSignUp: true,
      requireEmailVerification: false,
    },
    user: {
      additionalFields: {
        roles: { type: "string[]", required: false, defaultValue: [], input: false },
        extraScopes: { type: "string[]", required: false, defaultValue: [], input: false },
        status: { type: "string", required: true, defaultValue: "active", input: false },
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 30,
      updateAge: 60 * 60 * 24,
      additionalFields: {
        // No default. NULL is an unnarrowed session, which every sign-in that
        // does not ask for scopes must write.
        scopes: { type: "string[]", required: false, input: false },
        // Every session this instance makes is a legacy one (src/idp/idpSession.ts).
        kind: { type: "string", required: true, defaultValue: LEGACY_SESSION_KIND, input: false },
      },
    },
    plugins: [
      username({
        minUsernameLength: 3,
        maxUsernameLength: USERNAME_KEY_MAX,
        usernameValidator: (u) => /^[a-z0-9._-]+$/.test(u),
      }),
      passkey({
        rpID: config.rpId,
        rpName: "olliefms",
        origin: config.rpOrigin,
        // A credential id is one passkey (a unique index since migration
        // 0025): one already registered, to anyone, is refused before the
        // insert. A registration racing past this meets the index, and
        // src/idp/routes.ts answers it the same way.
        registration: {
          afterVerification: async ({ verification }) => {
            const id = verification.registrationInfo?.credential.id;
            if (duplicateCheck && id && (await passkeyRegistered(db, id))) throw passkeyAlreadyRegistered();
          },
        },
      }),
      bearer(),
    ],
    advanced: { database: { generateId: false } },
  });
}
export type Auth = ReturnType<typeof createAuth>;

let duplicateCheck = true;
// Tests turn the duplicate check off to force the race it cannot close (the
// unique index then refuses). Production leaves it on. Config cannot set it.
export function setPasskeyDuplicateCheck(on: boolean): void {
  duplicateCheck = on;
}

export const PASSKEY_ALREADY_REGISTERED = "PASSKEY_ALREADY_REGISTERED";
export const passkeyAlreadyRegistered = () =>
  new APIError("BAD_REQUEST", {
    code: PASSKEY_ALREADY_REGISTERED,
    message: "This passkey is already registered",
  });

export async function passkeyRegistered(db: Db, credentialId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: passkeyTable.id })
    .from(passkeyTable)
    .where(eq(passkeyTable.credentialID, credentialId))
    .limit(1);
  return row !== undefined;
}

// better-auth's internal createSession signature is
// (userId, dontRememberMe?, override?, overrideAll?, storageOptions?).
// Tests use this to hold a session they did not sign in for.
export function createSessionIssuer(auth: Auth) {
  return async (
    userId: string,
    // null is an unnarrowed session. An empty list is refused by the database.
    scopes: string[] | null,
  ) => {
    const ctx = await auth.$context;
    // Scopes on the INSERT, as in password sign-in: no unnarrowed row first.
    const s = await ctx.internalAdapter.createSession(
      userId,
      false,
      scopes !== null ? { scopes } : undefined,
    );
    if (!s?.token) throw new Error("Failed to create session");
    return s.token;
  };
}
