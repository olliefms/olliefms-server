import { nameArg } from "../../cli/args.js";
import { type AuditDraft, audited } from "../../cli/audit.js";
import { notFound, refused, usage } from "../../cli/errors.js";
import { list, table } from "../../cli/output.js";
import type { Command } from "../../cli/runner.js";
import type { Config } from "../../config.js";
import { createAuthServer, keyGraceSeconds } from "../authServer.js";
import { isClientId } from "../clientMetadata.js";
import {
  type AuthMethod,
  ClientSpecProblem,
  listClients,
  lockClient,
  presentClient,
  registerClient,
  removeClient,
  rotateClientSecret,
  setClientDisabled,
  specColumns,
} from "../clients.js";
import { clientScope } from "../clientsFile.js";
import { keySecret, rotateSigningKey } from "../keys.js";
import { companySignInCommands } from "./companySignIn.js";

// The authorization server's own commands: its signing keys and its clients.

const keyRotate: Command = {
  name: "idp key rotate",
  synopsis: "",
  summary:
    "Make a new signing key for IDP_SIGNING_ALG and retire the others. A retired key stays published " +
    "until every token it signed has expired. Also the fix when AUTH_SECRET or IDP_SIGNING_ALG changed.",
  prepare(_input, { config }) {
    const idp = config.idp;
    // builtinOnly refuses this in external mode before prepare runs.
    if (!idp) throw new Error("idp key rotate needs built-in mode");
    return async ({ db }) => {
      const secret = await keySecret(createAuthServer(db, config, { quiet: true }));
      const draft: AuditDraft = { target: null, detail: {} };
      const rotation = await audited(db, "idp key rotate", draft, async (tx) => {
        const done = await rotateSigningKey(tx, secret, config);
        Object.assign(draft.detail, { kid: done.kid, alg: done.alg, retired: done.retired });
        draft.target = done.kid;
        return done;
      });
      const until = new Date(Date.now() + keyGraceSeconds(idp) * 1000).toISOString();
      return {
        data: { kid: rotation.kid, alg: rotation.alg, retired: rotation.retired, publishedUntil: until },
        text: [
          `new signing key ${rotation.kid} (${rotation.alg})`,
          rotation.retired.length === 0
            ? "no other key was signing"
            : `retired ${rotation.retired.length} key(s); they stay published until ${until}`,
          "running servers see the new key within a minute; no restart is needed",
        ],
      };
    };
  },
};

// The plugin seeds the API resource the first time its instance is used, and
// a client is linked to it, so the instance is resolved before a transaction.
async function ensureResource(db: Parameters<typeof createAuthServer>[0], config: Config) {
  await createAuthServer(db, config, { quiet: true }).$context;
}

// <client> is a client id. Anything else is a usage error and is not repeated
// back: it may be a secret typed in the wrong place.
function clientArg(value: string | undefined): string {
  if (value === undefined || !isClientId(value)) throw usage("<client> must be a client id");
  return value;
}

// The client, locked, or a not-found refusal (audited without a target). A
// service account is changed only with its principal, by the service-account
// commands: removing or disabling its client alone would leave the principal
// behind, active.
async function lockedClient(tx: Parameters<typeof lockClient>[0], clientId: string, draft: AuditDraft) {
  const client = await lockClient(tx, clientId);
  if (!client) throw notFound("client-not-found", "no such client");
  draft.target = client.clientId;
  if (client.kind === "service") {
    throw refused("service-account", "this client is a service account; use olliefms idp service-account");
  }
  return client;
}

const clientAdd: Command = {
  name: "idp client add",
  synopsis:
    "--name N --redirect-uri U... [--post-logout-redirect-uri U...] [--public | --auth-method M] " +
    "[--scope S...] [--first-party]",
  summary:
    "Register an OAuth client for the authorization code flow with PKCE. Confidential unless --public; " +
    "its secret is printed once. --first-party skips consent. --scope limits what it may ask for.",
  options: {
    name: { type: "string" },
    "redirect-uri": { type: "string", multiple: true },
    "post-logout-redirect-uri": { type: "string", multiple: true },
    public: { type: "boolean" },
    "auth-method": { type: "string" },
    scope: { type: "string", multiple: true },
    "first-party": { type: "boolean" },
  },
  prepare(input, { config }) {
    const name = nameArg(input.string("name"));
    if (name === undefined) throw usage("--name is required");
    const isPublic = input.flag("public");
    const method = input.string("auth-method");
    if (isPublic && method !== undefined) throw usage("--public and --auth-method cannot be combined");
    let authMethod: AuthMethod = "client_secret_basic";
    if (isPublic) authMethod = "none";
    else if (method !== undefined) {
      if (method !== "client_secret_basic" && method !== "client_secret_post") {
        throw usage("--auth-method must be client_secret_basic or client_secret_post");
      }
      authMethod = method;
    }
    const scopeValues = input.strings("scope");
    const scopes = scopeValues.length
      ? scopeValues.map((value) => {
          const scope = clientScope(value, config.scopePrefix);
          if (!scope) throw usage("unknown scope; scopes are listed in docs/scopes.md");
          return scope;
        })
      : null;
    const spec = {
      name,
      redirectUris: input.strings("redirect-uri"),
      postLogoutRedirectUris: input.strings("post-logout-redirect-uri"),
      authMethod,
      scopes,
      firstParty: input.flag("first-party"),
    };
    try {
      specColumns(spec);
    } catch (err) {
      if (err instanceof ClientSpecProblem) throw usage(err.message);
      throw err;
    }
    return async ({ db }) => {
      await ensureResource(db, config);
      const draft: AuditDraft = {
        target: null,
        detail: {
          name,
          authMethod,
          redirectUris: spec.redirectUris,
          postLogoutRedirectUris: spec.postLogoutRedirectUris,
          scopes,
          firstParty: spec.firstParty,
        },
      };
      const made = await audited(db, "idp client add", draft, async (tx) => {
        const done = await registerClient(tx, config.apiResource, spec);
        draft.target = done.clientId;
        draft.detail.clientId = done.clientId;
        return done;
      });
      return {
        data: { clientId: made.clientId, ...(made.clientSecret ? { clientSecret: made.clientSecret } : {}) },
        text: [
          `client ${made.clientId} (${name})`,
          ...(made.clientSecret
            ? [`secret: ${made.clientSecret}`, "the secret is shown once; only its hash is stored"]
            : ["a public client: it has no secret and must use PKCE"]),
        ],
      };
    };
  },
};

const clientList: Command = {
  name: "idp client list",
  synopsis: "",
  summary: "List the OAuth clients, never their secrets.",
  prepare() {
    return async ({ db }) => {
      const clients = (await listClients(db)).map(presentClient);
      return {
        data: { clients },
        text: clients.length
          ? table([
              ["CLIENT", "KIND", "NAME", "TYPE", "STATUS", "FIRST PARTY", "LAST USED", "REDIRECT URIS"],
              ...clients.map((c) => [
                c.clientId,
                c.kind,
                c.name ?? "",
                c.type,
                c.status,
                c.firstParty ? "yes" : "no",
                c.lastUsedAt?.toISOString() ?? "never",
                list(c.redirectUris),
              ]),
            ])
          : ["no clients"],
      };
    };
  },
};

const clientRemove: Command = {
  name: "idp client remove",
  synopsis: "<client>",
  summary:
    "Remove a client with its refresh tokens, unspent codes and consents. Access tokens it holds run out.",
  args: [1, 1],
  prepare(input) {
    const clientId = clientArg(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: { clientId } };
      const done = await audited(db, "idp client remove", draft, async (tx) => {
        const client = await lockedClient(tx, clientId, draft);
        const removed = await removeClient(tx, clientId);
        Object.assign(draft.detail, {
          name: client.name,
          refreshTokens: removed.refreshTokens,
          codes: removed.codes,
        });
        return removed;
      });
      return {
        data: { clientId, removed: true, refreshTokens: done.refreshTokens, codes: done.codes },
        text: [
          `removed client ${clientId}`,
          `refresh tokens removed: ${done.refreshTokens}`,
          `unspent codes removed: ${done.codes}`,
        ],
      };
    };
  },
};

const clientStatus = (disabled: boolean): Command => ({
  name: disabled ? "idp client disable" : "idp client enable",
  synopsis: "<client>",
  summary: disabled
    ? "Disable a client: it can no longer authorize or get tokens, and its refresh tokens and unspent " +
      "codes are removed. Consents stay."
    : "Enable a disabled client. Its unspent codes are removed; refresh tokens are not restored. Consents stay.",
  args: [1, 1],
  prepare(input) {
    const clientId = clientArg(input.positionals[0]);
    const command = disabled ? "idp client disable" : "idp client enable";
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: { clientId } };
      const done = await audited(db, command, draft, async (tx) => {
        await lockedClient(tx, clientId, draft);
        const change = await setClientDisabled(tx, clientId, disabled);
        Object.assign(draft.detail, {
          changed: change.changed,
          ...(disabled ? { refreshTokens: change.refreshTokens } : {}),
          codes: change.codes,
        });
        return change;
      });
      return {
        data: { clientId, status: disabled ? "disabled" : "enabled", ...done },
        text: [
          `${disabled ? "disabled" : "enabled"} client ${clientId}${done.changed ? "" : " (no change)"}`,
          ...(disabled ? [`refresh tokens removed: ${done.refreshTokens}`] : []),
          `unspent codes removed: ${done.codes}`,
        ],
      };
    };
  },
});

const clientRotateSecret: Command = {
  name: "idp client rotate-secret",
  synopsis: "<client>",
  summary: "Give a confidential client a new secret, printed once. The old secret stops working at once.",
  args: [1, 1],
  prepare(input) {
    const clientId = clientArg(input.positionals[0]);
    return async ({ db }) => {
      const draft: AuditDraft = { target: null, detail: { clientId } };
      const secret = await audited(db, "idp client rotate-secret", draft, async (tx) => {
        const client = await lockedClient(tx, clientId, draft);
        if (client.authMethod === "none") throw refused("public-client", "a public client has no secret");
        return rotateClientSecret(tx, clientId);
      });
      return {
        data: { clientId, clientSecret: secret },
        text: [
          `new secret for client ${clientId}: ${secret}`,
          "the secret is shown once; only its hash is stored",
        ],
      };
    };
  },
};

export const idpCommands: readonly Command[] = [
  keyRotate,
  clientAdd,
  clientList,
  clientRemove,
  clientStatus(true),
  clientStatus(false),
  clientRotateSecret,
  ...companySignInCommands,
];
