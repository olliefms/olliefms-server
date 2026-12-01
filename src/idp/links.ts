import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, inArray, lt, sql } from "drizzle-orm";
import { refused } from "../cli/errors.js";
import { effectiveStatus, type UserRecord } from "../cli/output.js";
import type { Config } from "../config.js";
import type { Db, Tx } from "../db/client.js";
import { accountLink } from "../db/schema/auth.js";
import { uuidv7 } from "../ids.js";
import { idpNow } from "./idpSession.js";

// One-time links: a password reset, or a passkey enrolment, for one user,
// issued by an admin (CLI or API) because there is no mailer, and redeemed on
// the IdP's pages (src/idp/linkPages.ts). The token is 32 random bytes, shown
// once in the URL's fragment, so it never reaches a proxy's or this server's
// access log or a Referer; only its SHA-256 is stored. A link is single use,
// expires, is replaced by a newer link of its purpose, and dies with every
// sign-out everywhere (revokeUserCredentials).

export const LINK_PURPOSES = ["password-reset", "passkey-enrol"] as const;
export type LinkPurpose = (typeof LINK_PURPOSES)[number];

export const LINK_TTL_DEFAULT_SECONDS = 60 * 60;
export const LINK_TTL_MIN_SECONDS = 5 * 60;
export const LINK_TTL_MAX_SECONDS = 72 * 60 * 60;

// Where each purpose is redeemed, under the issuer.
export const RESET_PAGE = "/idp/account/reset";
export const RESET_ACCOUNT_PATH = "/idp/account/reset/account";
export const ENROL_PAGE = "/idp/account/enrol";
export const ENROL_OPTIONS_PATH = "/idp/account/enrol/options";
export const DONE_PAGE = "/idp/account/done";
export const LINK_SCRIPT_PATH = "/idp/assets/link.js";

const PAGE_OF: Record<LinkPurpose, string> = { "password-reset": RESET_PAGE, "passkey-enrol": ENROL_PAGE };

export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
export const hashToken = (token: string) => createHash("sha256").update(token).digest("base64url");

// Expired rows one issue clears, oldest first.
const PRUNE_BATCH = 32;

export type IssuedLink = { linkId: string; url: string; purpose: LinkPurpose; expiresAt: Date };

// The CLI's --ttl: a whole number of minutes, hours or days, 5m to 72h.
export function parseTtl(value: string): number | null {
  const match = /^(\d{1,4})([mhd])$/.exec(value);
  if (!match) return null;
  const seconds = Number(match[1]) * { m: 60, h: 3600, d: 86400 }[match[2] as "m" | "h" | "d"];
  return seconds >= LINK_TTL_MIN_SECONDS && seconds <= LINK_TTL_MAX_SECONDS ? seconds : null;
}

// A new link for a user the caller has locked (no key update) in this
// transaction, replacing any earlier link of the purpose. Refused for an
// account that is not active, and a password reset when local sign-in is off.
export async function issueLink(
  tx: Tx,
  config: Config,
  input: { user: UserRecord; purpose: LinkPurpose; ttlSeconds: number; createdBy: string | null },
): Promise<IssuedLink> {
  const idp = config.idp;
  if (!idp) throw new Error("links need built-in mode");
  const { user, purpose } = input;
  if (effectiveStatus(user) !== "active") {
    throw refused("account-inactive", "the account is not active; enable it first");
  }
  if (purpose === "password-reset" && !config.authLocalSignIn) {
    throw refused(
      "local-sign-in-disabled",
      "AUTH_LOCAL_SIGNIN is false: a password cannot be used to sign in",
    );
  }
  if (input.ttlSeconds < LINK_TTL_MIN_SECONDS || input.ttlSeconds > LINK_TTL_MAX_SECONDS) {
    throw new Error("link lifetime out of bounds");
  }
  const now = idpNow();
  const expired = tx
    .select({ id: accountLink.id })
    .from(accountLink)
    .where(lt(accountLink.expiresAt, now))
    .orderBy(accountLink.expiresAt)
    .limit(PRUNE_BATCH);
  await tx.delete(accountLink).where(inArray(accountLink.id, sql`(${expired})`));
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + input.ttlSeconds * 1000);
  const values = {
    tokenHash: hashToken(token),
    createdByPrincipalId: input.createdBy,
    createdAt: now,
    expiresAt,
  };
  // A new id too: the replaced link is a different link.
  const [row] = await tx
    .insert(accountLink)
    .values({ userId: user.id, purpose, ...values })
    .onConflictDoUpdate({
      target: [accountLink.userId, accountLink.purpose],
      set: { ...values, id: uuidv7() },
    })
    .returning({ id: accountLink.id });
  if (!row) throw new Error("the link was not stored");
  return {
    linkId: row.id,
    url: `${idp.issuer}${PAGE_OF[purpose].slice("/idp".length)}#${token}`,
    purpose,
    expiresAt,
  };
}

const live = (token: string, purpose: LinkPurpose) =>
  and(
    eq(accountLink.tokenHash, hashToken(token)),
    eq(accountLink.purpose, purpose),
    gt(accountLink.expiresAt, idpNow()),
  );

// The live link a token names for a purpose, without spending it.
export async function findLink(store: Db | Tx, token: string, purpose: LinkPurpose) {
  if (!TOKEN_RE.test(token)) return undefined;
  const [row] = await store
    .select({ id: accountLink.id, userId: accountLink.userId })
    .from(accountLink)
    .where(live(token, purpose))
    .limit(1);
  return row;
}

// Spends the link: deleted in the redeeming transaction, so a second use, or
// one racing this, finds nothing. Bound to the user the caller locked.
export async function spendLink(tx: Tx, token: string, purpose: LinkPurpose, userId: string) {
  if (!TOKEN_RE.test(token)) return undefined;
  const [row] = await tx
    .delete(accountLink)
    .where(and(live(token, purpose), eq(accountLink.userId, userId)))
    .returning({ id: accountLink.id });
  return row;
}
