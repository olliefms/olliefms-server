import { and, eq } from "drizzle-orm";
import type { Tx } from "../../db/client.js";
import { principal, pushSubscription } from "../../db/schema/index.js";
import { invalidToken, principalDisabled } from "../../http/problems.js";
import type { SignedIn } from "./principal.js";

// Web Push subscriptions are a way to read a person's notifications with no
// sign-in, so what ends their sign-ins everywhere ends these too: a lost phone
// must not go on showing them.
//
// The principal row orders the two sides. Ending writes it before it deletes;
// registering share-locks it before it inserts. So a subscription registered
// while this runs is either deleted here or refused there.

// In the transaction that signs the principal out everywhere.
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

// First in the transaction that registers one. An access token cannot be taken
// back, so one from before the sign-out is refused here though it has not
// expired; a client then refreshes it, which only a new sign-in can. iat counts
// whole seconds, so a token from the very second of the sign-out is refused.
export async function assertMayRegisterPush(tx: Tx, p: SignedIn): Promise<void> {
  const [row] = await tx
    .select({ status: principal.status, signedOutAt: principal.signedOutAt })
    .from(principal)
    .where(eq(principal.id, p.principalId))
    .for("share");
  if (row?.status !== "active") throw principalDisabled();
  if (p.kind !== "token" || !p.issuedAt || !row.signedOutAt) return;
  if (Math.floor(p.issuedAt.getTime() / 1000) <= Math.floor(row.signedOutAt.getTime() / 1000))
    throw invalidToken("signed out since this token was issued");
}
