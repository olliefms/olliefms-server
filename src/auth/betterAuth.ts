import { randomBytes } from "node:crypto";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer, username } from "better-auth/plugins";
import { eq } from "drizzle-orm";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema/index.js";
import { session as sessionTable } from "../db/schema/index.js";
import { USERNAME_KEY_MAX } from "./accountLimit.js";
import type { Role } from "./roles.js";

const SESSION_SECONDS = 60 * 60 * 24 * 30;

export type SessionWriter = {
  insert: Db["insert"];
  update: Db["update"];
};

export function createAuth(db: Db, config: Config) {
  return betterAuth({
    basePath: "/v1/auth",
    baseURL: config.publicBaseUrl,
    secret: config.authSecret,
    // Off in every environment. The router limiter keys on one shared address
    // when it cannot see the socket, and its 429s would spend our failure budget.
    // The api-key plugin's own rateLimit flag does not change this one.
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
      additionalFields: { roles: { type: "string[]", required: false, input: false } },
    },
    plugins: [
      username({
        minUsernameLength: 3,
        maxUsernameLength: USERNAME_KEY_MAX,
        usernameValidator: (u) => /^[a-z0-9._-]+$/.test(u),
      }),
      passkey({ rpID: config.rpId, rpName: "olliefms", origin: config.rpOrigin }),
      apiKey({
        apiKeyHeaders: "authorization",
        defaultPrefix: "olld_",
        enableMetadata: true,
        rateLimit: { enabled: false },
      }),
      bearer(),
    ],
    advanced: { database: { generateId: false } },
  });
}
export type Auth = ReturnType<typeof createAuth>;

// better-auth's internal createSession signature is
// (userId, dontRememberMe?, override?, overrideAll?, storageOptions?), not
// the (userId, ctx?, dontRememberMe?, override?) shape sketched in the brief.
export function createSessionIssuer(auth: Auth, db: Db) {
  return async (
    userId: string,
    roles: Role[] | null,
    store: SessionWriter = db,
    deviceSessionId?: string,
  ) => {
    // A device unlock passes its transaction so the session row and the
    // device lock commit together. Password sign-in uses better-auth's insert.
    if (deviceSessionId === undefined) {
      const ctx = await auth.$context;
      const s = await ctx.internalAdapter.createSession(userId);
      if (!s?.token) throw new Error("Failed to create session");
      if (roles !== null) {
        await store.update(sessionTable).set({ roles }).where(eq(sessionTable.token, s.token));
      }
      return s.token;
    }
    const now = new Date();
    const token = randomBytes(24).toString("base64url");
    await store.insert(sessionTable).values({
      userId,
      token,
      expiresAt: new Date(now.getTime() + SESSION_SECONDS * 1000),
      createdAt: now,
      updatedAt: now,
      roles,
      deviceSessionId,
    });
    return token;
  };
}
