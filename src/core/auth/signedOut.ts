import { and, eq } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { principal, pushSubscription } from "../../db/schema/index.js";
import { invalidToken, principalDisabled } from "../../http/problems.js";
import { BUILTIN_ISSUER } from "./directory.js";
import type { SignedIn } from "./principal.js";

// Web Push subscriptions are a way to read a person's notifications with no
// sign-in, so what ends their sign-ins everywhere ends these too: a lost phone
// must not go on showing them.
//
// The principal row orders the two sides. Ending writes it before it deletes;
// registering share-locks it before it inserts. So a subscription registered
// while this runs is either deleted here or refused there.

// In the transaction that signs the principal out everywhere, or cuts it off
// from its sign-in (unlink, relink).
export async function endPushSubscriptions(
  tx: Tx,
  who: { principalId: string } | { issuer: string; subject: string },
  now = new Date(),
): Promise<void> {
  const [row] = await tx
    .update(principal)
    .set({ signedOutAt: now })
    .where(
      "principalId" in who
        ? eq(principal.id, who.principalId)
        : and(eq(principal.issuer, who.issuer), eq(principal.subject, who.subject)),
    )
    .returning({ id: principal.id });
  if (row) await tx.delete(pushSubscription).where(eq(pushSubscription.principalId, row.id));
}

// An external issuer's clock may run ahead of ours by this much (the usual
// OIDC_CLOCK_TOLERANCE), so its tokens must be that much newer.
const ISSUER_CLOCK_AHEAD_MS = 60_000;
// A token with no iat can't be told from an old one, so for this long after a
// sign-out, longer than any sensible access token lasts, none is taken.
const NO_IAT_MS = 24 * 3600_000;

// Whether this access token could be from before the sign-out. iat counts whole
// seconds, so one from the very second of the sign-out could.
export function issuedBefore(
  token: { issuer: string; issuedAt?: Date },
  signedOutAt: Date,
  now = new Date(),
): boolean {
  if (!token.issuedAt) return now.getTime() - signedOutAt.getTime() < NO_IAT_MS;
  const ahead = token.issuer === BUILTIN_ISSUER ? 0 : ISSUER_CLOCK_AHEAD_MS;
  return Math.floor(token.issuedAt.getTime() / 1000) <= Math.floor((signedOutAt.getTime() + ahead) / 1000);
}

// In the transaction that registers a push subscription, or registers or
// changes a webhook, before it writes: both go on delivering after the access
// token that made them has expired. An access token cannot be taken back, so
// one from before the sign-out is refused here though it has not expired; a
// client then refreshes it, which only a new sign-in can.
export async function assertSignedInSince(tx: Tx, p: SignedIn): Promise<void> {
  const [row] = await tx
    .select({ status: principal.status, signedOutAt: principal.signedOutAt })
    .from(principal)
    .where(eq(principal.id, p.principalId))
    .for("share");
  if (row?.status !== "active") throw principalDisabled();
  if (p.kind === "token" && row.signedOutAt && issuedBefore(p, row.signedOutAt))
    throw invalidToken("signed out since this token was issued");
}
