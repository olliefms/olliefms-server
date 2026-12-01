import { randomBytes } from "node:crypto";
import { apiKey } from "@better-auth/api-key";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { bearer, username } from "better-auth/plugins";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema/index.js";
import { session as sessionTable } from "../db/schema/index.js";
import { USERNAME_KEY_MAX } from "./accountLimit.js";
import { mintedByDevice, signInDeviceCandidate } from "./provenance.js";
import { deviceIdForSignInSession } from "./signIn.js";

// Written on the INSERT. A follow-up UPDATE can commit the row and then fail,
// and revoke would not find it. Undefined omits the column.
const mintedByField = {
  type: "string" as const,
  required: false,
  input: false,
  returned: false,
  defaultValue: () => mintedByDevice(),
};

// Plugin `schema` options only rename columns that already exist. The stamp
// has to be a field on the plugin schema or adapter.create never writes it.
function stampMintedBy<T>(plugin: T, model: string): T {
  const fields = (plugin as { schema?: Record<string, { fields?: Record<string, unknown> }> }).schema?.[model]
    ?.fields;
  if (!fields) throw new Error(`better-auth plugin is missing the ${model} schema`);
  fields.mintedByDeviceSessionId = mintedByField;
  return plugin;
}

const SESSION_SECONDS = 60 * 60 * 24 * 30;

export type SessionWriter = {
  insert: Db["insert"];
  update: Db["update"];
};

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
      additionalFields: {
        // No default. NULL is an unnarrowed session, which every sign-in that
        // does not ask for scopes must write.
        scopes: { type: "string[]", required: false, input: false },
        // No default. The ownership hook sets this on a listed sign-in, and
        // unlock writes the column itself. A mintedByDevice() default would
        // stamp a sign-in route that is not on that list.
        deviceSessionId: {
          type: "string",
          required: false,
          input: false,
          returned: false,
        },
      },
    },
    // Sign-in stamps on the INSERT. The user id is the one better-auth put on
    // this session, which is the user the sign-in authenticated. A follow-up
    // UPDATE can commit the row and then fail, and revoke would miss it.
    // A session insert that is not an ownership sign-in does not take the
    // blanket device stamp, even when that context is active for other rows.
    databaseHooks: {
      session: {
        create: {
          before: async (session) => {
            if (signInDeviceCandidate()) {
              const deviceId = await deviceIdForSignInSession(db, session.userId);
              return { data: { deviceSessionId: deviceId } };
            }
            if (mintedByDevice()) return { data: { deviceSessionId: null } };
          },
        },
      },
    },
    plugins: [
      username({
        minUsernameLength: 3,
        maxUsernameLength: USERNAME_KEY_MAX,
        usernameValidator: (u) => /^[a-z0-9._-]+$/.test(u),
      }),
      stampMintedBy(
        passkey({
          rpID: config.rpId,
          rpName: "olliefms",
          origin: config.rpOrigin,
        }),
        "passkey",
      ),
      stampMintedBy(
        apiKey({
          apiKeyHeaders: "authorization",
          defaultPrefix: "olld_",
          enableMetadata: true,
          rateLimit: { enabled: false },
        }),
        "apikey",
      ),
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
    // null is an unnarrowed session. An empty list is refused by the database.
    scopes: string[] | null,
    store: SessionWriter = db,
    deviceSessionId?: string,
  ) => {
    // A device unlock passes its transaction so the session row and the
    // device lock commit together. Password sign-in uses better-auth's insert.
    if (deviceSessionId === undefined) {
      const ctx = await auth.$context;
      // Scopes on the INSERT, as in password sign-in: no unnarrowed row first.
      const s = await ctx.internalAdapter.createSession(
        userId,
        false,
        scopes !== null ? { scopes } : undefined,
      );
      if (!s?.token) throw new Error("Failed to create session");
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
      scopes,
      deviceSessionId,
    });
    return token;
  };
}
