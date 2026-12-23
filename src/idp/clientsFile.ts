import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { z } from "zod";
import { UNSAFE_NAME } from "../cli/args.js";
import { type Config, TENANT_ORIGIN } from "../config.js";
import { isScope, TENANT_PLACEHOLDER, toWire } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { adminAudit } from "../db/schema/adminAudit.js";
import { oauthClientResource } from "../db/schema/idp.js";
import {
  AUTH_METHODS,
  type ClientSpec,
  ClientSpecProblem,
  registerClient,
  specColumns,
  storedSpec,
  updateClient,
} from "./clients.js";
import { isOidcScope } from "./grant.js";
import { hashSecret } from "./secrets.js";

// IDP_CLIENTS_FILE: the clients an operator declares, applied at every boot
// after the migrations (src/boot.ts, through BuiltinAccounts.prepare). A client
// the file names is created when missing and otherwise brought to what the file
// says; one it does not name is left alone, and so is a client's disabled flag.
// A confidential client's secret comes from a file of its own
// (clientSecretFile), never from this one, and is stored hashed. Each create or
// change writes an admin_audit row (os_user "(server)") in the transaction
// that makes it. A file that does not parse, or names an impossible client,
// fails boot and changes nothing.
//
// {
//   "clients": [
//     { "clientId": "fleet-web", "name": "Fleet web", "authMethod": "none",
//       "redirectUris": ["https://fleet.example.com/callback"],
//       "postLogoutRedirectUris": ["https://fleet.example.com/"],
//       "scopes": ["olliefms:trips:read"], "firstParty": true },
//     { "clientId": "reports", "name": "Reports", "authMethod": "client_secret_basic",
//       "clientSecretFile": "reports.secret", "redirectUris": ["https://reports.example.com/cb"] }
//   ]
// }
//
// IDP_TENANT_CLIENTS_FILE has the same form and is every tenant's but the
// default one's: applied to each on its first request to a process, in its own
// identity provider. A redirect or post-logout URI there may hold {tenant} (the
// tenant's slug) or {base_url} (where it is reached), so one file gives each
// company its own copy of an app's client.

export class ClientsFileProblem extends Error {}

// Held for the seed's transaction, so instances booting together apply it once each, in turn.
export const CLIENT_SEED_LOCK = 0x6f6c6c6963;
export const CLIENT_ID_RE = /^[A-Za-z0-9._~-]{3,128}$/;
export const SECRET_MIN = 32;

const Entry = z
  .object({
    clientId: z.string().regex(CLIENT_ID_RE),
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls"),
    authMethod: z.enum(AUTH_METHODS),
    clientSecretFile: z.string().min(1).optional(),
    redirectUris: z.array(z.string()).min(1).max(20),
    postLogoutRedirectUris: z.array(z.string()).max(20).default([]),
    scopes: z.array(z.string()).max(200).optional(),
    firstParty: z.boolean().default(false),
  })
  .strict();
const ClientsFile = z.object({ clients: z.array(Entry).max(500) }).strict();

export type SeedEntry = { clientId: string; spec: ClientSpec; secret: string | null };

// A scope a client may be limited to: an OpenID Connect scope, or a catalog
// name with or without the prefix. The wire form is stored.
export function clientScope(value: string, prefix: string): string | null {
  if (isOidcScope(value)) return value;
  const name = value.startsWith(prefix) ? value.slice(prefix.length) : value;
  return isScope(name) ? toWire(name, prefix) : null;
}

export function readClientsFile(path: string, prefix: string): SeedEntry[] {
  return readFile("IDP_CLIENTS_FILE", path, prefix, (uri) => uri);
}

export type TenantPlace = { slug: string; baseUrl: string };
const BASE_URL_PLACEHOLDER = "{base_url}";

// Whether a slug or an address filled in here can only ever name the tenant's
// own place: {base_url} is the whole start of the URI, and {tenant} is the whole
// first label of the host (as in CORS_ORIGINS) or comes after the host. Anywhere
// else a slug someone picks at sign-up could complete a stranger's host name.
function wellPlaced(uri: string): boolean {
  const own = uri.startsWith(BASE_URL_PLACEHOLDER);
  const rest = own ? uri.slice(BASE_URL_PLACEHOLDER.length) : uri.replace(TENANT_ORIGIN, "$1");
  if (rest.includes(BASE_URL_PLACEHOLDER)) return false;
  if (own) return rest === "" || rest.startsWith("/");
  const beforePath = /^[^:/?#\\]*:(?:\/\/[^/?#\\]*)?/.exec(rest)?.[0];
  return beforePath !== undefined && !beforePath.includes("{");
}

// The entries for one tenant. The file is read once, here, and checked with an
// example tenant, so a bad file or a bad URI fails boot.
export function readTenantClientsFile(path: string, prefix: string): (place: TenantPlace) => SeedEntry[] {
  const templates = new Map<string, Pick<ClientSpec, "redirectUris" | "postLogoutRedirectUris">>();
  const fill = (uri: string, place: TenantPlace) =>
    uri.replaceAll(TENANT_PLACEHOLDER, place.slug).replaceAll(BASE_URL_PLACEHOLDER, place.baseUrl);
  const example: TenantPlace = { slug: "example", baseUrl: "https://example.com" };
  const entries = readFile(
    "IDP_TENANT_CLIENTS_FILE",
    path,
    prefix,
    (uri) => {
      const filled = fill(uri, example);
      // A misspelled placeholder would otherwise be registered as it stands.
      if (/[{}]/.test(filled)) {
        throw new ClientsFileProblem(
          "IDP_TENANT_CLIENTS_FILE: {tenant} and {base_url} are the only placeholders a URI may hold",
        );
      }
      if (/[{]/.test(uri) && !wellPlaced(uri)) {
        throw new ClientsFileProblem(
          "IDP_TENANT_CLIENTS_FILE: {base_url} must start a URI and be followed by / or nothing, and " +
            "{tenant} must be the first part of a host name or come after it",
        );
      }
      return filled;
    },
    (clientId, uris) => templates.set(clientId, uris),
  );
  return (place) =>
    entries.map((entry) => {
      const uris = templates.get(entry.clientId);
      if (!uris) throw new Error("a client with no redirect URIs");
      const spec: ClientSpec = {
        ...entry.spec,
        redirectUris: uris.redirectUris.map((uri) => fill(uri, place)),
        postLogoutRedirectUris: uris.postLogoutRedirectUris.map((uri) => fill(uri, place)),
      };
      try {
        specColumns(spec);
      } catch (err) {
        if (!(err instanceof ClientSpecProblem)) throw err;
        throw new ClientsFileProblem(
          `IDP_TENANT_CLIENTS_FILE: ${entry.clientId} for ${place.slug}: ${err.message}`,
        );
      }
      return { ...entry, spec };
    });
}

// Parsed and checked in full before anything is written. Messages name the
// entry by position and never quote a secret.
function readFile(
  setting: string,
  path: string,
  prefix: string,
  uriFor: (uri: string) => string,
  asWritten: (
    clientId: string,
    uris: Pick<ClientSpec, "redirectUris" | "postLogoutRedirectUris">,
  ) => void = () => {},
): SeedEntry[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new ClientsFileProblem(`${setting} cannot be read`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ClientsFileProblem(`${setting} is not JSON`);
  }
  const parsed = ClientsFile.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ClientsFileProblem(
      `${setting}: ${issue?.path.join(".") ?? ""} ${issue?.message ?? "is invalid"}`,
    );
  }
  const seen = new Set<string>();
  return parsed.data.clients.map((entry, at) => {
    const where = `${setting}: clients.${at}`;
    if (seen.has(entry.clientId)) throw new ClientsFileProblem(`${where}: clientId is listed twice`);
    seen.add(entry.clientId);
    let secret: string | null = null;
    if (entry.authMethod === "none") {
      if (entry.clientSecretFile) throw new ClientsFileProblem(`${where}: a public client has no secret`);
    } else {
      if (!entry.clientSecretFile) throw new ClientsFileProblem(`${where}: clientSecretFile is required`);
      const file = isAbsolute(entry.clientSecretFile)
        ? entry.clientSecretFile
        : resolve(dirname(path), entry.clientSecretFile);
      try {
        secret = readFileSync(file, "utf8").replace(/\r?\n$/, "");
      } catch {
        throw new ClientsFileProblem(`${where}: clientSecretFile cannot be read`);
      }
      if (secret.length < SECRET_MIN || /\s/.test(secret)) {
        throw new ClientsFileProblem(
          `${where}: the secret must be at least ${SECRET_MIN} characters, no spaces`,
        );
      }
    }
    let scopes: string[] | null = null;
    if (entry.scopes) {
      scopes = entry.scopes.map((value) => {
        const scope = clientScope(value, prefix);
        if (!scope) throw new ClientsFileProblem(`${where}: an unknown scope is listed`);
        return scope;
      });
    }
    asWritten(entry.clientId, entry);
    const spec: ClientSpec = {
      name: entry.name,
      redirectUris: entry.redirectUris.map(uriFor),
      postLogoutRedirectUris: entry.postLogoutRedirectUris.map(uriFor),
      authMethod: entry.authMethod,
      scopes,
      firstParty: entry.firstParty,
    };
    try {
      specColumns(spec);
    } catch (err) {
      if (err instanceof ClientSpecProblem) throw new ClientsFileProblem(`${where}: ${err.message}`);
      throw err;
    }
    return { clientId: entry.clientId, spec, secret };
  });
}

const sameList = (a: readonly string[] | null | undefined, b: readonly string[] | null | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((value, i) => value === b[i]));

export type SeedResult = { created: string[]; changed: string[] };

// One transaction for the whole file: it applies entirely or not at all.
export async function applyClientsFile(
  db: Db,
  config: Config,
  entries: readonly SeedEntry[],
): Promise<SeedResult> {
  const result: SeedResult = { created: [], changed: [] };
  if (!entries.length) return result;
  await db.transaction(
    async (tx) => {
      await lockForTenant(tx, CLIENT_SEED_LOCK);
      for (const entry of entries) {
        const stored = await storedSpec(tx, entry.clientId);
        // A service account or a self-registered client is not the file's to
        // rewrite: its grant types would change and its principal stay behind.
        if (stored && stored.kind !== "interactive") {
          throw new ClientsFileProblem(
            `clients file: clients.${entries.indexOf(entry)} names a service account or a dynamic client`,
          );
        }
        const audit = (fields: Record<string, unknown>) =>
          tx.insert(adminAudit).values({
            command: "idp client seed",
            target: entry.clientId,
            osUser: "(server)",
            result: "ok",
            detail: { clientId: entry.clientId, name: entry.spec.name, ...fields },
          });
        if (!stored) {
          await registerClient(tx, config.apiResource, entry.spec, {
            clientId: entry.clientId,
            ...(entry.secret !== null ? { clientSecret: entry.secret } : {}),
          });
          await audit({ created: true, authMethod: entry.spec.authMethod });
          result.created.push(entry.clientId);
          continue;
        }
        const want = specColumns(entry.spec);
        const differs: string[] = [];
        if (stored.name !== want.name) differs.push("name");
        if (!sameList(stored.redirectUris, want.redirectUris)) differs.push("redirectUris");
        if (!sameList(stored.postLogoutRedirectUris ?? [], want.postLogoutRedirectUris)) {
          differs.push("postLogoutRedirectUris");
        }
        if (stored.tokenEndpointAuthMethod !== want.tokenEndpointAuthMethod) differs.push("authMethod");
        if (!sameList(stored.scopes, want.scopes)) differs.push("scopes");
        if ((stored.skipConsent === true) !== want.skipConsent) differs.push("firstParty");
        const storedSecret = stored.clientSecret ?? null;
        const wantSecret = entry.secret === null ? null : hashSecret(entry.secret);
        if (storedSecret !== wantSecret) differs.push("secret");
        if (
          stored.kind !== want.kind ||
          stored.applicationType !== want.applicationType ||
          stored.requirePKCE !== true ||
          stored.enableEndSession !== true ||
          !sameList(stored.grantTypes, want.grantTypes) ||
          (stored.clientCredentialsScopes?.length ?? 0) > 0
        ) {
          differs.push("settings");
        }
        await tx
          .insert(oauthClientResource)
          .values({ clientId: entry.clientId, resourceId: config.apiResource, createdAt: new Date() })
          .onConflictDoNothing();
        if (!differs.length) continue;
        // A new way to authenticate, or new redirect URIs, ends the grants made
        // under the old ones (src/idp/clients.ts, updateClient).
        const dropGrants = differs.includes("authMethod") || differs.includes("redirectUris");
        const dropped = await updateClient(tx, entry.clientId, entry.spec, entry.secret, { dropGrants });
        await audit({ changed: differs, ...(dropGrants ? { dropped } : {}) });
        result.changed.push(entry.clientId);
      }
    },
    { isolationLevel: "read committed" },
  );
  return result;
}
