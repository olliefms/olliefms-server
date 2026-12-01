import { userInfo } from "node:os";
import type { Db, Tx } from "../db/client.js";
import { adminAudit } from "../db/schema/index.js";
import { CliError } from "./errors.js";
import { stripControls } from "./output.js";

// The only detail fields each command may record. Anything else is dropped, so
// a password, hash, token, email address or raw argument cannot reach the table
// by being added to a draft.
const DETAIL_FIELDS = {
  "create-owner": ["username", "userId", "roles", "created"],
  "user add": ["username", "userId", "roles", "extraScopes", "emailVerified", "allowPrivileged"],
  "user disable": ["username", "userId", "reason", "previousStatus", "revoked"],
  "user enable": ["username", "userId", "previousStatus", "revoked"],
  "user role set": ["username", "userId", "roles", "before", "after"],
  "user role add": ["username", "userId", "roles", "before", "after"],
  "user role remove": ["username", "userId", "roles", "before", "after"],
  "user scope grant": ["username", "userId", "scopes", "before", "after", "allowPrivileged"],
  "user scope revoke": ["username", "userId", "scopes", "before", "after"],
  "user password set": ["username", "userId", "credentialCreated", "revoked"],
  "user passkey reset": ["username", "userId", "credential", "passkeysDeleted", "revoked"],
  "user sessions revoke": ["username", "userId", "revoked"],
  "user unlock": ["username", "userId", "rowsCleared"],
  "principal add": ["principalId", "issuer", "subject", "kind"],
  "principal relink": ["principalId", "fromIssuer", "fromSubject", "toIssuer", "toSubject", "map"],
  "principal unlink": ["principalId", "fromIssuer", "fromSubject"],
  "principal disable": ["principalId", "previousStatus", "revoked"],
  "principal enable": ["principalId", "previousStatus", "revoked"],
  "device revoke": ["deviceId", "truckId", "changed", "credentialsDeleted"],
  "idp key rotate": ["kid", "alg", "retired"],
  "idp client add": [
    "clientId",
    "name",
    "authMethod",
    "redirectUris",
    "postLogoutRedirectUris",
    "scopes",
    "firstParty",
  ],
  "idp client remove": ["clientId", "name", "refreshTokens", "codes"],
  "idp client disable": ["clientId", "changed", "refreshTokens", "codes"],
  "idp client enable": ["clientId", "changed", "codes"],
  "idp client rotate-secret": ["clientId"],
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

async function write(
  store: Pick<Db, "insert">,
  command: AuditedCommand,
  draft: AuditDraft,
  outcome: { result: "ok" } | { result: "refused"; refusal: string | undefined },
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
    osUser: osUser(),
    result: outcome.result,
    detail: outcome.result === "refused" ? { ...detail, refusal: outcome.refusal } : detail,
  });
}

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
        for (const draft of drafts) await write(tx, command, draft, { result: "ok" });
        return result;
      },
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    if (err instanceof CliError && (err.code === "refused" || err.code === "not_found")) {
      for (const draft of drafts) {
        await write(db, command, draft, { result: "refused", refusal: err.reason });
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
        await write(tx, command, draft, { result: "ok" });
        return result;
      },
      // Set here: owner protection depends on it, and the database default can differ.
      { isolationLevel: "read committed" },
    );
  } catch (err) {
    if (err instanceof CliError && (err.code === "refused" || err.code === "not_found")) {
      await write(db, command, draft, { result: "refused", refusal: err.reason });
    }
    throw err;
  }
}
