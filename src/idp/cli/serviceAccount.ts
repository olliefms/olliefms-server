import { nameArg, UNSAFE_NAME } from "../../cli/args.js";
import { type AuditDraft, audited } from "../../cli/audit.js";
import { usage } from "../../cli/errors.js";
import { list, stripControls, table } from "../../cli/output.js";
import type { Command } from "../../cli/runner.js";
import type { Config } from "../../config.js";
import { isScope, type Scope } from "../../core/auth/public.js";
import { createAuthServer } from "../authServer.js";
import { CLIENT_ID_RE } from "../clientsFile.js";
import {
  createServiceAccount,
  deleteServiceAccount,
  listServiceAccounts,
  lockServiceAccount,
  rotateServiceAccountSecret,
  type ServiceAccountView,
  setServiceAccountStatus,
} from "../serviceAccounts.js";

// `olliefms idp service-account …`: machine access (plan §5.1.2). A service
// account is an OAuth client using client_credentials and its principal,
// created, changed and deleted together (src/idp/serviceAccounts.ts). The
// secret is printed once and only its hash is stored.

const DESCRIPTION_MAX = 500;

// <client> is a client id. Anything else is a usage error and is not repeated
// back: it may be a secret typed in the wrong place.
function clientArg(value: string | undefined): string {
  if (value === undefined || !CLIENT_ID_RE.test(value)) throw usage("<client> must be a client id");
  return value;
}

// Catalog names, short or with the prefix. No wildcard, no "all", and no
// OpenID Connect scope (a service account has no user to describe). A bad
// value is not repeated back.
export function serviceScopeArgs(values: readonly string[], prefix: string): Scope[] {
  if (!values.length) throw usage("--scope is required; list each scope the service account needs");
  const scopes = values.map((value) => {
    const name = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (!isScope(name)) {
      throw usage(
        "unknown scope; scopes are listed in docs/scopes.md (catalog names only: no wildcard, all or " +
          "OpenID Connect scope)",
      );
    }
    return name;
  });
  return [...new Set(scopes)];
}

export function descriptionArg(value: string | undefined): string | null {
  if (value === undefined) return null;
  const text = value.trim();
  if (!text || text.length > DESCRIPTION_MAX || stripControls(text) !== text || UNSAFE_NAME.test(text)) {
    throw usage(`--description must be 1 to ${DESCRIPTION_MAX} printable characters`);
  }
  return text;
}

async function ensureResource(db: Parameters<typeof createAuthServer>[0], config: Config) {
  await createAuthServer(db, config, { quiet: true }).$context;
}

const shortName = (wire: string, prefix: string) =>
  wire.startsWith(prefix) ? wire.slice(prefix.length) : wire;

const create: Command = {
  name: "idp service-account create",
  synopsis:
    "--name N --scope S... [--allow-privileged] [--description T] " +
    "[--auth-method client_secret_basic|client_secret_post]",
  summary:
    "Register a service account: an OAuth client using client_credentials, for exactly the scopes listed, " +
    "and its principal, together. system:admin, users:write and the operator's instance:read, " +
    "instance:provision, instance:support and instance:write need --allow-privileged. The secret is " +
    "printed once.",
  options: {
    name: { type: "string" },
    scope: { type: "string", multiple: true },
    "allow-privileged": { type: "boolean" },
    description: { type: "string" },
    "auth-method": { type: "string" },
  },
  prepare(input, { config }) {
    const name = nameArg(input.string("name"));
    if (name === undefined) throw usage("--name is required");
    const scopes = serviceScopeArgs(input.strings("scope"), config.scopePrefix);
    const description = descriptionArg(input.string("description"));
    const method = input.string("auth-method") ?? "client_secret_basic";
    if (method !== "client_secret_basic" && method !== "client_secret_post") {
      throw usage("--auth-method must be client_secret_basic or client_secret_post");
    }
    const allowPrivileged = input.flag("allow-privileged");
    const idp = config.idp;
    if (!idp) throw new Error("idp service-account create needs built-in mode");
    return async ({ db }) => {
      await ensureResource(db, config);
      const draft: AuditDraft = {
        target: null,
        detail: {
          name,
          scopes: scopes.map((s) => `${config.scopePrefix}${s}`),
          allowPrivileged,
          authMethod: method,
          descriptionSet: description !== null,
        },
      };
      const made = await audited(db, "idp service-account create", draft, async (tx) => {
        const done = await createServiceAccount(tx, config, {
          name,
          scopes,
          allowPrivileged,
          operator: true,
          authMethod: method,
          description,
        });
        draft.target = done.clientId;
        Object.assign(draft.detail, { clientId: done.clientId, principalId: done.principalId });
        return done;
      });
      return {
        data: {
          clientId: made.clientId,
          principalId: made.principalId,
          clientSecret: made.clientSecret,
          scopes: made.scopes,
        },
        text: [
          `service account ${made.clientId} (${name})`,
          `principal ${made.principalId}`,
          `secret: ${made.clientSecret}`,
          "the secret is shown once; only its hash is stored",
          `token: POST ${idp.issuer}/oauth2/token grant_type=client_credentials resource=${config.apiResource}`,
        ],
      };
    };
  },
};

const present = (s: ServiceAccountView) => ({
  clientId: s.clientId,
  name: s.name,
  description: s.description,
  authMethod: s.authMethod,
  scopes: s.scopes,
  status: s.status,
  principalId: s.principalId,
  principalStatus: s.principalStatus,
  createdAt: s.createdAt,
  lastUsedAt: s.lastUsedAt,
});

const listCommand: Command = {
  name: "idp service-account list",
  synopsis: "[--status enabled|disabled]",
  summary: "List the service accounts with their scopes, principal and last use, never their secrets.",
  options: { status: { type: "string" } },
  prepare(input, { config }) {
    const status = input.string("status");
    if (status !== undefined && status !== "enabled" && status !== "disabled") {
      throw usage("--status must be enabled or disabled");
    }
    return async ({ db }) => {
      const accounts = (await listServiceAccounts(db, status ? { status } : {})).map(present);
      return {
        data: { serviceAccounts: accounts },
        text: accounts.length
          ? table([
              ["CLIENT", "NAME", "SCOPES", "STATUS", "PRINCIPAL", "CREATED", "LAST USED"],
              ...accounts.map((s) => [
                s.clientId,
                s.name ?? "",
                list(s.scopes.map((scope) => shortName(scope, config.scopePrefix))),
                s.status,
                s.principalId ? `${s.principalId} (${s.principalStatus})` : "(missing)",
                s.createdAt?.toISOString() ?? "",
                s.lastUsedAt?.toISOString() ?? "never",
              ]),
            ])
          : ["no service accounts"],
      };
    };
  },
};

const status = (disabled: boolean): Command => {
  const command = disabled ? "idp service-account disable" : "idp service-account enable";
  return {
    name: command,
    synopsis: "<client>",
    summary: disabled
      ? "Disable a service account: its client gets no new token and its principal is disabled, so a token " +
        "already issued is refused at once."
      : "Enable a service account: its client and its principal, even one disabled on its own.",
    args: [1, 1],
    prepare(input) {
      const clientId = clientArg(input.positionals[0]);
      return async ({ db }) => {
        const draft: AuditDraft = { target: null, detail: { clientId } };
        const done = await audited(db, command, draft, async (tx) => {
          const client = await lockServiceAccount(tx, clientId);
          draft.target = client.clientId;
          const change = await setServiceAccountStatus(tx, clientId, disabled);
          Object.assign(draft.detail, {
            name: change.client.name,
            principalId: change.principalAfter.id,
            changed: change.changed,
            principalBefore: change.principalBefore.status,
          });
          return change;
        });
        const clientStatus = done.client.disabled ? "disabled" : "enabled";
        return {
          data: {
            clientId,
            status: clientStatus,
            principalId: done.principalAfter.id,
            principalStatus: done.principalAfter.status,
            changed: done.changed,
          },
          text: [
            `${clientStatus} service account ${clientId}${done.changed ? "" : " (no change)"}`,
            `principal ${done.principalAfter.id}: ${done.principalAfter.status}`,
          ],
        };
      };
    },
  };
};

const rotate: Command = {
  name: "idp service-account rotate-secret",
  synopsis: "<client>",
  summary:
    "Give a service account a new secret, printed once. The old secret stops working at once; tokens " +
    "already issued run out.",
  args: [1, 1],
  prepare(input) {
    const clientId = clientArg(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: { clientId } };
      const done = await audited(db, "idp service-account rotate-secret", draft, async (tx) => {
        const rotated = await rotateServiceAccountSecret(tx, clientId);
        draft.target = rotated.client.clientId;
        return rotated;
      });
      return {
        data: { clientId, clientSecret: done.clientSecret },
        text: [
          `new secret for service account ${clientId}: ${done.clientSecret}`,
          "the secret is shown once; only its hash is stored",
        ],
      };
    };
  },
};

const remove: Command = {
  name: "idp service-account delete",
  synopsis: "<client>",
  summary:
    "Delete a service account's client. Its principal is disabled and unlinked, and kept for history; " +
    "its tokens stop working at once.",
  args: [1, 1],
  prepare(input) {
    const clientId = clientArg(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: { clientId } };
      const done = await audited(db, "idp service-account delete", draft, async (tx) => {
        const deleted = await deleteServiceAccount(tx, clientId);
        draft.target = deleted.client.clientId;
        Object.assign(draft.detail, {
          name: deleted.client.name,
          principalId: deleted.principalId,
          scopes: deleted.client.scopes,
        });
        return deleted;
      });
      return {
        data: { clientId, deleted: true, principalId: done.principalId },
        text: [
          `deleted service account ${clientId}`,
          done.principalId
            ? `principal ${done.principalId} is disabled and unlinked, and kept`
            : "it had no principal linked to it",
        ],
      };
    };
  },
};

export const serviceAccountCommands: readonly Command[] = [
  create,
  listCommand,
  status(true),
  status(false),
  rotate,
  remove,
];
