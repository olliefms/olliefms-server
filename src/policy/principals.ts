import { BUILTIN_ISSUER, type PrincipalRecord } from "../core/auth/directory.js";
import { hidePlaceholderAddresses, isRealEmail } from "../core/auth/email.js";
import type { SignedIn } from "../core/auth/principal.js";
import { matchableIssuers, SENTINEL_ISSUERS, UNLINKED_ISSUER } from "../core/auth/provisioning.js";
import { covers, hasScope, SCOPE, type Scope } from "../core/auth/scopes.js";
import type { PrincipalKind, PrincipalStatus } from "../db/schema/index.js";
import { cannotDisableSelf, insufficientScope } from "../http/problems.js";
import { fields, internal, present } from "./present.js";

// Who may see and change the principal directory, and what of it is shown.

export type PrincipalView = {
  id: string;
  kind: PrincipalKind;
  issuer: string | null;
  subject: string | null;
  status: PrincipalStatus;
  displayName: string;
  username: string | null;
  name: string | null;
  email: string | null;
  emailVerified: boolean;
  orphaned: boolean;
  createdAt: string;
  lastSeenAt: string | null;
};

// This server, as far as showing an issuer needs it. externalIssuer is
// OIDC_ISSUER, or null in built-in mode.
// builtinIssuer: the built-in issuer's URL (src/core/auth/directory.ts).
export type Instance = { externalIssuer: string | null; builtinIssuer: string };

const SHOWN = fields<PrincipalView>()(
  "id",
  "kind",
  "issuer",
  "subject",
  "status",
  "displayName",
  "username",
  "name",
  "email",
  "emailVerified",
  "orphaned",
  "createdAt",
  "lastSeenAt",
);
const NOTHING = fields<PrincipalView>()();

// users:write answers with the principal it changed, so it sees the same fields.
export const principalFieldMask = (p: SignedIn) =>
  covers(p.scopes, SCOPE.usersRead) || covers(p.scopes, SCOPE.usersWrite) ? SHOWN : NOTHING;

// A URL, or null: for a marker, and for a built-in account while an external
// issuer is trusted. The built-in marker is never shown.
function shownIssuerOf(stored: string, { externalIssuer, builtinIssuer }: Instance): string | null {
  if (stored === BUILTIN_ISSUER) return externalIssuer === null ? builtinIssuer : null;
  return (SENTINEL_ISSUERS as readonly string[]).includes(stored) ? null : stored;
}

const text = (value: string | null) => (value === null ? null : hidePlaceholderAddresses(value));

function viewOf(row: PrincipalRecord, instance: Instance): PrincipalView {
  const email = row.email !== null && isRealEmail(row.email) ? row.email : null;
  return {
    id: row.id,
    kind: row.kind,
    issuer: shownIssuerOf(row.issuer, instance),
    // An unlinked principal's stored subject is a filler.
    subject: row.issuer === UNLINKED_ISSUER ? null : hidePlaceholderAddresses(row.subject),
    status: row.status,
    displayName: hidePlaceholderAddresses(row.displayName),
    username: text(row.username),
    name: text(row.name),
    email,
    emailVerified: email !== null && row.emailVerified,
    orphaned: !matchableIssuers(instance.externalIssuer).includes(row.issuer),
    createdAt: row.createdAt.toISOString(),
    lastSeenAt: row.lastSeenAt?.toISOString() ?? null,
  };
}

export const presentPrincipal = (p: SignedIn, row: PrincipalRecord, instance: Instance) =>
  present(internal(viewOf(row, instance)), principalFieldMask(p));

// What disabling or enabling asks beyond the route's users:write. Throws the
// refusal. owner says the target holds the owner role, which only built-in mode
// can know; changing one also needs system:admin. entitled is a built-in
// account's scopes, also built-in mode only: the caller must cover each, as on
// /v1/idp/users (the dominance rule, src/policy/accounts.ts). With an external
// issuer the server cannot know what an account holds, so neither applies.
export function assertCanSetPrincipalStatus(
  p: SignedIn,
  status: PrincipalStatus,
  target: { id: string; owner: boolean; entitled: readonly Scope[] | null },
  prefix: string,
): void {
  if (status === "disabled" && target.id === p.principalId) throw cannotDisableSelf();
  if (target.owner && !hasScope(p.scopes, SCOPE.systemAdmin)) {
    throw insufficientScope(SCOPE.systemAdmin, prefix);
  }
  for (const scope of target.entitled ?? []) {
    if (!covers(p.scopes, scope)) throw insufficientScope(scope, prefix);
  }
}
