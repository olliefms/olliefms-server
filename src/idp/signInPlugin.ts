import { createHash, randomBytes } from "node:crypto";
import type { GenericEndpointContext } from "@better-auth/core";
import {
  type AuthenticationResponseJSON,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, gt, inArray, like, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { demoKind } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import {
  account as accountTable,
  passkey as passkeyTable,
  user as userTable,
  verification,
} from "../db/schema/auth.js";
import { findActiveAccount } from "./account.js";
import { USERNAME_KEY_MAX } from "./accountLimit.js";
import { keepApps } from "./companySignIn/apps.js";
import { connectUnknown, enterMatched, type Sent, stillConnected } from "./companySignIn/attempts.js";
import { ownSignInRefused } from "./companySignIn/rule.js";
import { VISITOR_ROLES, visitorUsername } from "./demo.js";
import { IDP_SESSION_ABSOLUTE_SECONDS, idpNow } from "./idpSession.js";
import { waitForPasswordWork } from "./passwordWork.js";

// The authorization server's own sign-in: a better-auth plugin on the IdP
// instance with five endpoints. Each that signs in creates an IdP session
// (kind "idp"), sets the IdP session cookie and carries the signed oauth_query
// it was given; the oauth-provider plugin's hooks see the cookie being set and
// resume the authorization it names, answering with where the browser goes
// next. There is no return URL of our own anywhere.
//
// None of these is reachable from outside: src/idp/pages.ts calls them through
// the instance's handler after its own checks (Origin, CSRF, the local sign-in
// switch and the sign-in limiter), and the app mounts no route that forwards to
// them. They are not disabled inside better-auth only because the pages call them.

export const SIGN_IN_PASSWORD_PATH = "/sign-in/password";
export const SIGN_IN_PASSKEY_OPTIONS_PATH = "/sign-in/passkey/options";
export const SIGN_IN_PASSKEY_PATH = "/sign-in/passkey";
export const SIGN_IN_DEMO_PATH = "/sign-in/demo";
export const SIGN_IN_COMPANY_PATH = "/sign-in/company";
export const IDP_SIGN_IN_PATHS = [
  SIGN_IN_PASSWORD_PATH,
  SIGN_IN_PASSKEY_OPTIONS_PATH,
  SIGN_IN_PASSKEY_PATH,
  SIGN_IN_DEMO_PATH,
  SIGN_IN_COMPANY_PATH,
] as const;

const LOOKED_UP_USERNAME = new RegExp(`^[a-z0-9._-]{3,${USERNAME_KEY_MAX}}$`);

// How long a passkey challenge may be answered, and how it is stored: in the
// verification table under its own prefix, written here and never through
// better-auth's adapter (whose verification hook accepts authorization codes
// only). Keyed by the challenge's hash, deleted when it is answered.
export const PASSKEY_CHALLENGE_SECONDS = 5 * 60;
export const PASSKEY_CHALLENGE_PREFIX = "idp-passkey-challenge:";
const challengeIdentifier = (challenge: string) =>
  `${PASSKEY_CHALLENGE_PREFIX}${createHash("sha256").update(challenge).digest("base64url")}`;
// Expired challenges one options request clears, oldest first.
const CHALLENGE_PRUNE_BATCH = 32;

// The one failure every sign-in refusal answers with, whatever the reason.
const invalidCredentials = () =>
  new APIError("UNAUTHORIZED", { code: "INVALID_CREDENTIALS", message: "Sign-in failed" });

// A person at the company's own server whom nobody knows here yet, and whom the
// account signing in is about to be connected to (src/idp/companySignIn/).
const Holder = z.object({ state: z.string().max(64), browser: z.string().max(64) });

// Said only to someone who has just proved whose account it is.
export const COMPANY_SIGN_IN_ONLY = "COMPANY_SIGN_IN_ONLY";
export const COMPANY_CONNECT_FAILED = "COMPANY_CONNECT_FAILED";

export type SignInPluginSettings = {
  db: Db;
  // RP_ID, and the issuer's origin: the only origin an assertion may come from.
  rpId: string;
  expectedOrigin: string;
};

export function idpSignIn(settings: SignInPluginSettings) {
  const { db, rpId, expectedOrigin } = settings;

  // Signs a user in: an IdP session, its cookie, and nothing else. stands: asked
  // once the session is there, and ends it on a no. sent:
  // what the company's own server said with it, kept with the session. The
  // oauth-provider after-hook then answers with the next step.
  const signIn = async (
    ctx: GenericEndpointContext,
    userId: string,
    sent?: Sent | null,
    stands?: () => Promise<boolean>,
  ): Promise<{ signedIn: true }> => {
    const session = await ctx.context.internalAdapter.createSession(userId);
    if (!session?.token) throw new APIError("INTERNAL_SERVER_ERROR", { message: "No session was made" });
    if (stands && !(await stands())) {
      await ctx.context.internalAdapter.deleteSession(session.token);
      throw invalidCredentials();
    }
    if (sent) await keepApps(db, session.id, sent);
    const user = await ctx.context.internalAdapter.findUserById(userId);
    if (!user) throw new APIError("INTERNAL_SERVER_ERROR", { message: "No session was made" });
    // The cookie lasts to the 90-day cap, so it outlives the idle extensions
    // the row gets as the session is used; the row still enforces 30 days idle
    // and 90 absolute (src/idp/idpSession.ts).
    await setSessionCookie(ctx, { session, user }, false, { maxAge: IDP_SESSION_ABSOLUTE_SECONDS });
    return { signedIn: true };
  };

  // What an account's own password or passkey, just checked, is good for: to
  // connect the person to the company's own server, or to come in where that
  // server is not the only way.
  const admitOwn = async (
    userId: string,
    connecting: z.infer<typeof Holder> | undefined,
  ): Promise<Sent | null> => {
    if (connecting) {
      const sent = await connectUnknown(db, connecting, userId);
      if (sent) return sent;
      throw new APIError("CONFLICT", { code: COMPANY_CONNECT_FAILED, message: "Not connected" });
    }
    if (await ownSignInRefused(db, userId)) {
      throw new APIError("FORBIDDEN", { code: COMPANY_SIGN_IN_ONLY, message: "Not by a password" });
    }
    return null;
  };

  return {
    id: "olliefms-idp-sign-in",
    endpoints: {
      // Username and password. The same work, one verify or one hash, and the
      // same answer for an unknown username, a user with no password, a wrong
      // password and an account that is not active.
      idpSignInPassword: createAuthEndpoint(
        SIGN_IN_PASSWORD_PATH,
        {
          method: "POST",
          body: z.object({
            username: z.string().max(USERNAME_KEY_MAX),
            password: z.string().min(1).max(1024),
            oauth_query: z.string().min(1),
            connecting: Holder.optional(),
          }),
        },
        async (ctx) => {
          const { password } = ctx.body;
          // Lowercased as the username plugin normalises it (the page has already).
          const username = ctx.body.username.toLowerCase();
          if (!LOOKED_UP_USERNAME.test(username)) throw invalidCredentials();
          const [row] = await db
            .select({ id: userTable.id, hash: accountTable.password })
            .from(userTable)
            .leftJoin(
              accountTable,
              and(eq(accountTable.userId, userTable.id), eq(accountTable.providerId, "credential")),
            )
            .where(eq(userTable.username, username))
            .limit(1);
          await waitForPasswordWork();
          if (!row?.hash) {
            await ctx.context.password.hash(password);
            throw invalidCredentials();
          }
          if (!(await ctx.context.password.verify({ hash: row.hash, password }))) throw invalidCredentials();
          // After the verify, so a disabled account costs the same as a wrong password.
          if (!(await findActiveAccount(db, row.id))) throw invalidCredentials();
          const sent = await admitOwn(row.id, ctx.body.connecting);
          return ctx.json(await signIn(ctx, row.id, sent));
        },
      ),

      // Vouched for by the company's own server: the attempt says who, is read
      // here whatever the page believed, and lets them in once.
      idpSignInCompany: createAuthEndpoint(
        SIGN_IN_COMPANY_PATH,
        { method: "POST", body: Holder.extend({ oauth_query: z.string().min(1) }) },
        async (ctx) => {
          const entered = await enterMatched(db, ctx.body);
          if (!entered) throw invalidCredentials();
          const { userId } = entered;
          return ctx.json(await signIn(ctx, userId, entered, () => stillConnected(db, userId)));
        },
      ),

      // No password: only in a demo made for a visitor, whose row says so and is
      // read here whatever the page believed, and only for its three accounts
      // (docs/design/demo-company.md, DM12). Without oauth_query it signs in and
      // resumes nothing.
      idpSignInDemo: createAuthEndpoint(
        SIGN_IN_DEMO_PATH,
        {
          method: "POST",
          body: z.object({ role: z.enum(VISITOR_ROLES), oauth_query: z.string().min(1).optional() }),
        },
        async (ctx) => {
          if ((await demoKind(db)) !== "visitor") throw invalidCredentials();
          const [row] = await db
            .select({ id: userTable.id })
            .from(userTable)
            .where(eq(userTable.username, visitorUsername(ctx.body.role)))
            .limit(1);
          if (!row || !(await findActiveAccount(db, row.id))) throw invalidCredentials();
          return ctx.json(await signIn(ctx, row.id));
        },
      ),

      // A challenge for a discoverable credential, single use, for 5 minutes.
      idpSignInPasskeyOptions: createAuthEndpoint(
        SIGN_IN_PASSKEY_OPTIONS_PATH,
        { method: "POST" },
        async (ctx) => {
          await pruneChallenges(db);
          const options = await generateAuthenticationOptions({
            rpID: rpId,
            userVerification: "required",
            allowCredentials: [],
            timeout: PASSKEY_CHALLENGE_SECONDS * 1000,
            challenge: randomBytes(32),
          });
          const now = idpNow();
          await db.insert(verification).values({
            identifier: challengeIdentifier(options.challenge),
            value: "passkey-authentication",
            expiresAt: new Date(now.getTime() + PASSKEY_CHALLENGE_SECONDS * 1000),
            createdAt: now,
            updatedAt: now,
          });
          return ctx.json(options);
        },
      ),

      // An assertion for a challenge this server made and nobody has answered,
      // from the issuer's origin for RP_ID, with user verification, a counter
      // that does not go back, by a passkey of an active account.
      idpSignInPasskey: createAuthEndpoint(
        SIGN_IN_PASSKEY_PATH,
        {
          method: "POST",
          body: z.object({
            response: z.record(z.string(), z.unknown()),
            oauth_query: z.string().min(1),
            connecting: Holder.optional(),
          }),
        },
        async (ctx) => {
          const response = ctx.body.response as unknown as AuthenticationResponseJSON;
          const challenge = challengeOf(response);
          // Spent before anything else is checked, so a challenge is answered once.
          if (!challenge || !(await consumeChallenge(db, challenge))) throw invalidCredentials();
          if (typeof response.id !== "string" || response.id.length === 0 || response.id.length > 1024) {
            throw invalidCredentials();
          }
          const [stored] = await db
            .select({
              id: passkeyTable.id,
              userId: passkeyTable.userId,
              credentialID: passkeyTable.credentialID,
              publicKey: passkeyTable.publicKey,
              counter: passkeyTable.counter,
              transports: passkeyTable.transports,
            })
            .from(passkeyTable)
            .where(eq(passkeyTable.credentialID, response.id))
            .limit(1);
          if (!stored) throw invalidCredentials();
          let newCounter: number;
          try {
            const verified = await verifyAuthenticationResponse({
              response,
              expectedChallenge: challenge,
              expectedOrigin,
              expectedRPID: rpId,
              expectedType: "webauthn.get",
              requireUserVerification: true,
              credential: {
                id: stored.credentialID,
                publicKey: new Uint8Array(Buffer.from(stored.publicKey, "base64")),
                counter: stored.counter,
                ...(stored.transports
                  ? {
                      transports: stored.transports
                        .split(",")
                        .filter(Boolean) as AuthenticatorTransportName[],
                    }
                  : {}),
              },
            });
            if (!verified.verified || !verified.authenticationInfo.userVerified) throw invalidCredentials();
            newCounter = verified.authenticationInfo.newCounter;
          } catch {
            throw invalidCredentials();
          }
          // The counter moves only from the value just checked: two answers
          // racing with one counter cannot both pass.
          const moved = await db
            .update(passkeyTable)
            .set({ counter: newCounter })
            .where(and(eq(passkeyTable.id, stored.id), eq(passkeyTable.counter, stored.counter)))
            .returning({ id: passkeyTable.id });
          if (moved.length !== 1) throw invalidCredentials();
          if (!(await findActiveAccount(db, stored.userId))) throw invalidCredentials();
          const sent = await admitOwn(stored.userId, ctx.body.connecting);
          return ctx.json(await signIn(ctx, stored.userId, sent));
        },
      ),
    },
  } satisfies BetterAuthPlugin;
}

type AuthenticatorTransportName = "ble" | "cable" | "hybrid" | "internal" | "nfc" | "smart-card" | "usb";

// The challenge the client data names, or null when it cannot be read.
function challengeOf(response: AuthenticationResponseJSON): string | null {
  const clientData = response?.response?.clientDataJSON;
  if (typeof clientData !== "string" || clientData.length > 4096) return null;
  try {
    const parsed = JSON.parse(Buffer.from(clientData, "base64url").toString("utf8")) as {
      challenge?: unknown;
    };
    return typeof parsed.challenge === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(parsed.challenge)
      ? parsed.challenge
      : null;
  } catch {
    return null;
  }
}

async function consumeChallenge(db: Db, challenge: string): Promise<boolean> {
  const spent = await db
    .delete(verification)
    .where(
      and(eq(verification.identifier, challengeIdentifier(challenge)), gt(verification.expiresAt, idpNow())),
    )
    .returning({ id: verification.id });
  return spent.length > 0;
}

async function pruneChallenges(db: Db): Promise<void> {
  const doomed = db
    .select({ id: verification.id })
    .from(verification)
    .where(
      and(
        like(verification.identifier, `${PASSKEY_CHALLENGE_PREFIX}%`),
        lt(verification.expiresAt, idpNow()),
      ),
    )
    .orderBy(verification.expiresAt)
    .limit(CHALLENGE_PRUNE_BATCH);
  await db.delete(verification).where(inArray(verification.id, sql`(${doomed})`));
}
