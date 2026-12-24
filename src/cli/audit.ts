import { userInfo } from "node:os";
import { clientIdOf, errorCodeOrName, type SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { adminAudit } from "../db/schema/index.js";
import { CliError } from "./errors.js";
import { stripControls } from "./output.js";

// The only detail fields each command may record. Anything else is dropped, so
// a password, hash, token, email address or raw argument cannot reach the table
// by being added to a draft.
const DETAIL_FIELDS = {
  "create-owner": ["username", "userId", "roles", "created"],
  "bootstrap owner": ["username", "userId", "roles", "created"],
  // credentialKind: the kind of credential that acted, on the admin API's rows.
  "user add": [
    "username",
    "userId",
    "roles",
    "extraScopes",
    "emailVerified",
    "allowPrivileged",
    "credentialKind",
  ],
  "user disable": ["username", "userId", "reason", "previousStatus", "revoked", "credentialKind"],
  "user enable": ["username", "userId", "previousStatus", "revoked", "credentialKind"],
  "user role set": ["username", "userId", "roles", "before", "after", "credentialKind"],
  "user role add": ["username", "userId", "roles", "before", "after"],
  "user role remove": ["username", "userId", "roles", "before", "after"],
  "user scope grant": ["username", "userId", "scopes", "before", "after", "allowPrivileged"],
  "user scope revoke": ["username", "userId", "scopes", "before", "after"],
  "user scope set": ["username", "userId", "scopes", "before", "after", "allowPrivileged", "credentialKind"],
  "user password set": ["username", "userId", "credentialCreated", "revoked", "credentialKind"],
  "user passkey reset": [
    "username",
    "userId",
    "credential",
    "passkeysDeleted",
    "revoked",
    "purpose",
    "linkId",
    "expiresAt",
  ],
  "user sessions revoke": ["username", "userId", "revoked", "credentialKind"],
  "user unlock": ["username", "userId", "rowsCleared"],
  "user password reset-link": ["username", "userId", "purpose", "linkId", "expiresAt", "credentialKind"],
  "user passkey enrol-link": [
    "username",
    "userId",
    "purpose",
    "linkId",
    "expiresAt",
    "resetPasskeys",
    "passkeysDeleted",
    "revoked",
    "credentialKind",
  ],
  "user link redeem": ["username", "userId", "purpose", "linkId", "revoked", "passkeyId"],
  "principal add": ["principalId", "issuer", "subject", "kind"],
  "principal relink": ["principalId", "fromIssuer", "fromSubject", "toIssuer", "toSubject", "map"],
  "principal unlink": ["principalId", "fromIssuer", "fromSubject"],
  "principal disable": ["principalId", "previousStatus", "revoked"],
  "principal enable": ["principalId", "previousStatus", "revoked"],
  "device revoke": ["deviceId", "truckId", "changed", "credentialsDeleted"],
  // The API's: a pairing code made, cancelled or redeemed. Never the code.
  "device pairing-code create": ["pairingId", "truckId", "deviceId", "expiresAt", "credentialKind"],
  "device pairing-code cancel": ["pairingId", "truckId", "deviceId", "changed", "credentialKind"],
  // demoCodeId in place of pairingId: by a demo company's code (src/demo).
  "device pair": ["pairingId", "demoCodeId", "truckId", "deviceId", "again", "credentialsDeleted"],
  // Never the code.
  "demo code create": ["codeId", "expiresAt", "replaced", "tabletsRevoked"],
  "demo code revoke": ["codeId", "tabletsRevoked"],
  // truckId is absent for the company's default. changes: each setting named and
  // its new value, null for going back.
  "tablet settings set": ["truckId", "changes", "credentialKind"],
  "document purge": ["archivedBefore", "documents", "kept", "files"],
  "ifta rates import": ["rows", "added", "replaced", "quarters"],
  "v2 import": [
    "replace",
    "discardChanges",
    "payFrom",
    "loads",
    "trips",
    "invoices",
    "settlements",
    "documents",
    "replaced",
  ],
  "webhook disable": ["webhookId", "principalId", "url", "changed"],
  "push rotate-key": ["dropped"],
  "tenant create": ["slug", "name", "baseUrl", "demo", "tenantId", "featuresOff", "credentialKind"],
  // created: false when an owner who has not set the account up was sent a new link.
  "tenant owner invite": [
    "slug",
    "tenantId",
    "username",
    "userId",
    "created",
    "purpose",
    "linkId",
    "expiresAt",
    "credentialKind",
  ],
  // In the operator's own tenant with the slug, in the company looked at with by and reason.
  "tenant support look": ["slug", "tenantId", "by", "reason", "credentialKind"],
  "tenant suspend": ["slug", "tenantId", "previousStatus", "credentialKind"],
  "tenant resume": ["slug", "tenantId", "previousStatus", "credentialKind"],
  "tenant close": [
    "slug",
    "tenantId",
    "from",
    "reason",
    "recordsKeptUntil",
    "previousFrom",
    "previousReason",
    "deletionCalledOff",
    "credentialKind",
  ],
  "tenant reopen": [
    "slug",
    "tenantId",
    "previousFrom",
    "previousReason",
    "deletionCalledOff",
    "credentialKind",
  ],
  "tenant deletion schedule": ["slug", "tenantId", "after", "reason", "previousAfter", "credentialKind"],
  "tenant deletion cancel": ["slug", "tenantId", "previousAfter", "credentialKind"],
  // The record that stays of a deleted company: begun, then done.
  "tenant delete": ["slug", "tenantId", "reason", "after", "closedFrom", "noticedAt", "toldOn", "again"],
  "tenant delete finish": ["slug", "tenantId", "rows", "tables", "files"],
  // The company's own: who took its records, which part, and how much.
  "company export": ["part", "files", "bytes", "credentialKind"],
  "tenant features set": ["features", "credentialKind"],
  "tenant chrome set": ["path"],
  "tenant chrome remove": ["changed"],
  "tenant chrome switch": ["on", "credentialKind"],
  "tenant settings set": ["setting", "value", "credentialKind"],
  "tenant settings unset": ["setting", "credentialKind"],
  "module enable": ["module", "changed", "resumed", "credentialKind"],
  "module disable": ["module", "changed", "credentialKind"],
  // Setting names only, never a value.
  "module settings set": ["module", "fields", "secretsSet", "secretsCleared", "credentialKind"],
  "module connect": ["module", "account", "credentialKind"],
  "module disconnect": ["module", "changed", "credentialKind"],
  // A module's own command (olliefms <module> <command>): which one, never its arguments.
  "module command": ["module", "command"],
  "email smtp set": ["host", "port", "tls", "user", "fromAddress", "passwordChanged", "credentialKind"],
  "email smtp unset": ["changed", "credentialKind"],
  "email suppression remove": ["address", "changed", "credentialKind"],
  "brand set": ["displayName", "replyTo", "mainColor", "menuColor", "credentialKind"],
  "brand logo set": ["mediaType", "width", "height", "bytes", "sha256", "credentialKind"],
  "brand logo remove": ["changed", "credentialKind"],
  "brand theme set": ["name", "files", "bytes", "credentialKind"],
  "brand theme remove": ["changed", "credentialKind"],
  "idp key rotate": ["kid", "alg", "retired"],
  "idp client add": [
    "clientId",
    "name",
    "authMethod",
    "redirectUris",
    "postLogoutRedirectUris",
    "scopes",
    "firstParty",
    "credentialKind",
  ],
  "idp client remove": ["clientId", "name", "refreshTokens", "codes", "credentialKind"],
  "idp client disable": ["clientId", "changed", "refreshTokens", "codes", "credentialKind"],
  "idp client enable": ["clientId", "changed", "codes", "credentialKind"],
  "idp client rotate-secret": ["clientId", "credentialKind"],
  // issuer and clientId are the provider's public names. Never the secret.
  "company sign-in set": [
    "issuer",
    "clientId",
    "secretChanged",
    "enabled",
    "required",
    "matchEmail",
    "recheckDays",
    "disconnected",
    "signedOut",
    "credentialKind",
  ],
  "company sign-in remove": ["issuer", "disconnected", "signedOut", "credentialKind"],
  "company sign-in off": ["issuer", "changed", "signedOut"],
  "user company sign-in connect": ["userId", "linkedBy", "issuer"],
  "user company sign-in disconnect": [
    "userId",
    "username",
    "issuer",
    "sessions",
    "refreshTokens",
    "credentialKind",
  ],
  // Never a secret, and never the description, which is free text.
  "idp service-account create": [
    "name",
    "clientId",
    "principalId",
    "scopes",
    "allowPrivileged",
    "authMethod",
    "descriptionSet",
    "credentialKind",
  ],
  "idp service-account disable": [
    "clientId",
    "name",
    "principalId",
    "changed",
    "principalBefore",
    "credentialKind",
  ],
  "idp service-account enable": [
    "clientId",
    "name",
    "principalId",
    "changed",
    "principalBefore",
    "credentialKind",
  ],
  "idp service-account rotate-secret": ["clientId", "credentialKind"],
  "idp service-account delete": ["clientId", "name", "principalId", "scopes", "credentialKind"],
} as const satisfies Record<string, readonly string[]>;

export type AuditedCommand = keyof typeof DETAIL_FIELDS;

// Filled in as the command learns who and what it is changing. It outlives a
// rolled-back transaction, so a refusal row records what was asked.
export type AuditDraft = { target: string | null; detail: Record<string, unknown> };

const TEXT_MAX = 500;

// Free text (a reason, a stored legacy value) can hold anything, so words that
// hold an address are removed and length is bounded.
function safeText(text: string): string {
  return stripControls(text)
    .split(/(\s+)/)
    .map((word) => (word.includes("@") ? "[address]" : word))
    .join("")
    .slice(0, TEXT_MAX);
}

function safeValue(value: unknown): unknown {
  if (typeof value === "string") return safeText(value);
  if (Array.isArray(value)) return value.map(safeValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([name, entry]) => [name, safeValue(entry)]));
}

// The account the process runs as: the container user under docker exec.
function osUser(): string {
  try {
    return userInfo().username;
  } catch {
    // A uid with no passwd entry.
    return `uid:${process.getuid?.() ?? "unknown"}`;
  }
}

// Who acted: the OS account for the CLI; "(api)" and the caller's principal
// for the admin API, with the client whose token it used; "(server)" for what the server does on its own.
export type AuditActor = { osUser: string; actorPrincipalId: string | null; actorClientId: string | null };

export const apiActor = (p: SignedIn): AuditActor => ({
  osUser: "(api)",
  actorPrincipalId: p.principalId,
  actorClientId: clientIdOf(p),
});

export type AuditOutcome = { result: "ok" } | { result: "refused"; refusal: string | undefined };

// One admin_audit row, through the allow-list. The CLI writes its rows through
// audited; the admin API and the server's own changes call this directly, in
// the change's transaction or, for a refusal, on their own.
export async function recordAudit(
  store: Pick<Db, "insert">,
  command: AuditedCommand,
  draft: AuditDraft,
  outcome: AuditOutcome,
  actor?: AuditActor,
) {
  const allowed: readonly string[] = DETAIL_FIELDS[command];
  const detail = Object.fromEntries(
    Object.entries(draft.detail)
      .filter(([name, value]) => allowed.includes(name) && value !== undefined)
      .map(([name, value]) => [name, safeValue(value)]),
  );
  await store.insert(adminAudit).values({
    command,
    target: draft.target === null ? null : safeText(draft.target),
    osUser: actor?.osUser ?? osUser(),
    actorPrincipalId: actor?.actorPrincipalId ?? null,
    actorClientId: actor?.actorClientId ?? null,
    result: outcome.result,
    detail: outcome.result === "refused" ? { ...detail, refusal: outcome.refusal } : detail,
  });
}

// A refusal's own row for the HTTP routes, written after the change rolled
// back. When it cannot be written, the refusal still answers: the failure is
// logged by its code only (a database error's message can hold what was
// given), never in the refusal's place. The CLI's audited does not use it: a
// host command whose refusal went unrecorded fails (exit 1), so the operator
// sees it (test/integration/cli.safety.test.ts).
export async function recordRefusal(
  store: Pick<Db, "insert">,
  command: AuditedCommand,
  draft: AuditDraft,
  refusal: string | undefined,
  actor?: AuditActor,
): Promise<void> {
  try {
    await recordAudit(store, command, draft, { result: "refused", refusal }, actor);
  } catch (err) {
    console.error(`admin_audit: the refusal of ${command} was not recorded (${errorCodeOrName(err)})`);
  }
}

// A refusal or a missing target: what is audited on its own after a rollback.
export const isRefusal = (err: unknown): err is CliError =>
  err instanceof CliError && (err.code === "refused" || err.code === "not_found");

// audited for a command that changes several targets at once (principal
// relink --map): one row per draft, all in the change's transaction, or one
// refused row per draft after it rolled back.
export async function auditedEach<T>(
  db: Db,
  command: AuditedCommand,
  drafts: readonly AuditDraft[],
  change: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction(
      async (tx) => {
        const result = await change(tx);
        for (const draft of drafts) await recordAudit(tx, command, draft, { result: "ok" });
        return result;
      },
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    if (isRefusal(err)) {
      for (const draft of drafts) {
        await recordAudit(db, command, draft, { result: "refused", refusal: err.reason });
      }
    }
    throw err;
  }
}

// Runs a mutating command. The change and its audit row commit together. A
// refusal or a missing target rolls the change back and is recorded on its own.
// Any other failure changes nothing and records nothing.
export async function audited<T>(
  db: Db,
  command: AuditedCommand,
  draft: AuditDraft,
  change: (tx: Tx) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction(
      async (tx) => {
        const result = await change(tx);
        await recordAudit(tx, command, draft, { result: "ok" });
        return result;
      },
      // Set here: owner protection depends on it, and the database default can differ.
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    if (isRefusal(err)) {
      await recordAudit(db, command, draft, { result: "refused", refusal: err.reason });
    }
    throw err;
  }
}
