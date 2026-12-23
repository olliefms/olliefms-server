import type { Tx } from "../../db/client.js";
import { principalDisabled } from "../../http/problems.js";
import type { BuiltinAccounts } from "./builtin.js";
import { type SignedIn, scopeMissing } from "./principal.js";
import { covers, type Scope } from "./scopes.js";

// What a caller may do now, for a write that administers accounts or creates
// something durable (the admin API, principal status, credential and device
// management). An access token's scopes were fixed when it was minted, and a
// role taken away since must not come back through it: in built-in mode the
// caller's authority is its scopes cut down to what its account is entitled to
// now, read in the write's own transaction under the owner lock with the
// account's rows share locked, so no role or status change commits between
// the judgement and the write. An account that is not active has none.
//
// A device's scopes were worked out from the company's choices when this
// request began (src/core/auth/devices.ts).
// External mode: the external issuer's token is the authority, unchanged.
//
// Domain writes (terminals and facilities, src/terminals and src/facilities)
// judge their caller the same way, so a demoted or disabled account is refused
// at once. Reads still trust the token's scopes until it expires.

// The scopes of the caller's that its entitlement still covers.
export function withEntitlement<P extends SignedIn>(p: P, entitled: readonly Scope[]): P {
  return { ...p, scopes: p.scopes.filter((scope) => covers(entitled, scope)) };
}

// Called first in the write's transaction, before any row lock: it takes the
// owner lock (built-in mode), then the caller's own rows.
export async function currentAuthority<P extends SignedIn>(
  tx: Tx,
  builtin: Pick<BuiltinAccounts, "entitlement"> | undefined,
  p: P,
): Promise<P> {
  if (p.kind === "device" || !builtin) return p;
  const entitled = await builtin.entitlement(tx, p.principalId);
  if (entitled === null) throw principalDisabled();
  return withEntitlement(p, entitled);
}

// The route's scope, judged again on the caller's current authority.
export function assertStillHolds(p: SignedIn, scope: Scope, prefix: string): void {
  if (!covers(p.scopes, scope)) throw scopeMissing(p, scope, prefix);
}
