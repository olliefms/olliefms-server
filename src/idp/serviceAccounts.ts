import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { notFound, refused } from "../cli/errors.js";
import type { Config } from "../config.js";
import {
  BUILTIN_ISSUER,
  createServicePrincipal,
  endPushSubscriptions,
  findPrincipalBySubject,
  inDefaultTenant,
  type PrincipalRecord,
  retireServicePrincipal,
  SCOPE,
  type Scope,
  scopeDef,
  setStatus,
  toWire,
} from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { oauthClient } from "../db/schema/idp.js";
import { principal as principalTable } from "../db/schema/index.js";
import {
  type ClientRecord,
  lockClient,
  registerClient,
  removeClient,
  rotateClientSecret,
  setClientDisabled,
} from "./clients.js";
import { lockOwners } from "./ownerProtection.js";
import { newClientSecret } from "./secrets.js";

// Service accounts: an OAuth client using client_credentials, for exactly the
// scopes an admin listed, and its principal (builtin, client id), kind
// service. The CLI (`olliefms idp service-account …`) and the admin API
// (/v1/idp/clients with kind "service") share these. Each runs in the caller's
// read-committed transaction and throws refused or notFound with a stable
// reason, which the caller audits.
//
// Lock order, as every admin write: the owner lock first (callerNow takes it
// for the admin API; it is taken again here, which costs nothing), then the
// client row, then the principal row. A principal status change
// (src/core/auth/principalStatus.ts) takes the owner lock, then the principal
// row, and reads the client's scopes without a lock; the owner lock orders it
// with these, so no two of them wait on each other's rows.

// What a service account may never be given: a scope no route uses and no
// bundle holds yet (backlog), one being removed (retired), or one no role
// holds and none may be given (heldByNone), as for a user. An operator scope
// (instance:*) is given only by the host's CLI (operator: true), in the default
// tenant, the one tenant it counts in.
export function assertServiceScopes(
  scopes: readonly Scope[],
  { allowPrivileged, operator = false }: { allowPrivileged: boolean; operator?: boolean },
): void {
  if (!scopes.length) throw refused("no-scope", "a service account needs at least one scope");
  for (const scope of scopes) {
    const def = scopeDef(scope);
    if (def.backlog || def.retired || def.heldByNone) {
      throw refused("unavailable-scope", `${scope} cannot be given to a service account`);
    }
    if (def.operatorOnly && !operator) {
      throw refused(
        "operator-scope",
        `${scope} is the server operator's: give it on the server's host, with olliefms idp service-account create`,
      );
    }
    if (def.operatorOnly && !inDefaultTenant()) {
      throw refused("operator-scope", `${scope} counts only in the default tenant; leave --tenant out`);
    }
  }
  if (allowPrivileged) return;
  for (const scope of scopes) {
    if (PRIVILEGED_SCOPES.includes(scope) || scopeDef(scope).operatorOnly) {
      throw refused(
        "privileged-scope",
        `${scope} is privileged; allow it explicitly (--allow-privileged, or allowPrivileged)`,
      );
    }
  }
}

export const PRIVILEGED_SCOPES: readonly Scope[] = [
  SCOPE.systemAdmin,
  SCOPE.usersWrite,
  SCOPE.companyExport,
  SCOPE.companyImport,
];

export type ServiceAccountInput = {
  name: string;
  scopes: Scope[];
  allowPrivileged: boolean;
  // Made by the host's CLI, which alone may give an operator scope.
  operator?: boolean;
  authMethod: "client_secret_basic" | "client_secret_post";
  description: string | null;
};

export type CreatedServiceAccount = {
  clientId: string;
  clientSecret: string;
  principalId: string;
  // On the wire.
  scopes: string[];
};

// The client and its principal, in the caller's transaction: a failure of
// either rolls back both. The caller resolves the authorization server's
// instance first (it seeds the API resource the client is linked to). The
// secret is made before the owner lock is taken.
export async function createServiceAccount(
  tx: Tx,
  config: Config,
  input: ServiceAccountInput,
): Promise<CreatedServiceAccount> {
  const scopes = [...new Set(input.scopes)];
  assertServiceScopes(scopes, input);
  const wire = scopes.map((scope) => toWire(scope, config.scopePrefix));
  const secret = newClientSecret();
  await lockOwners(tx);
  const made = await registerClient(
    tx,
    config.apiResource,
    {
      kind: "service",
      name: input.name,
      authMethod: input.authMethod,
      scopes: wire,
      description: input.description,
    },
    { clientSecret: secret },
  );
  const principal = await createServicePrincipal(tx, { clientId: made.clientId, name: input.name });
  return { clientId: made.clientId, clientSecret: secret, principalId: principal.id, scopes: wire };
}

const notAServiceAccount = () => notFound("service-account-not-found", "no such service account");
const principalMissing = () =>
  refused(
    "service-principal-missing",
    "the service account's principal is missing or no longer linked to it; delete the service account",
  );

// The service account's client, locked, after the owner lock. A client of
// another kind answers as a missing one.
export async function lockServiceAccount(tx: Tx, clientId: string): Promise<ClientRecord> {
  await lockOwners(tx);
  const client = await lockClient(tx, clientId);
  if (client?.kind !== "service") throw notAServiceAccount();
  return client;
}

// Its principal, locked (after the client).
async function lockServicePrincipal(tx: Tx, clientId: string): Promise<PrincipalRecord> {
  const principal = await findPrincipalBySubject(tx, BUILTIN_ISSUER, clientId, { lock: true });
  if (principal?.kind !== "service") throw principalMissing();
  return principal;
}

export type ServiceStatusChange = {
  client: ClientRecord;
  changed: boolean;
  // What disabling the client removed (a service account holds no grants).
  dropped: { refreshTokens: number; codes: number };
  principalBefore: PrincipalRecord;
  principalAfter: PrincipalRecord;
};

// Disables or enables both halves. Enable enables the principal too, even one
// disabled on its own with `principal disable`; the audit row records how it
// was. A client already locked by the caller (to judge it) is locked again.
export async function setServiceAccountStatus(
  tx: Tx,
  clientId: string,
  disabled: boolean,
): Promise<ServiceStatusChange> {
  await lockServiceAccount(tx, clientId);
  const principalBefore = await lockServicePrincipal(tx, clientId);
  const change = await setClientDisabled(tx, clientId, disabled);
  const status = disabled ? "disabled" : "active";
  const principalAfter =
    principalBefore.status === status ? principalBefore : await setStatus(tx, principalBefore.id, status);
  if (!principalAfter) throw principalMissing();
  // On both, as setPrincipalStatus does.
  if (principalAfter.status !== principalBefore.status)
    await endPushSubscriptions(tx, { principalId: principalAfter.id });
  const client = await lockClient(tx, clientId);
  if (!client) throw notAServiceAccount();
  return {
    client,
    dropped: { refreshTokens: change.refreshTokens, codes: change.codes },
    changed: change.changed || principalAfter.status !== principalBefore.status,
    principalBefore,
    principalAfter,
  };
}

// A new secret, in force at once. Tokens already issued run out (at most
// IDP_ACCESS_TOKEN_TTL). The secret is made before any lock.
export async function rotateServiceAccountSecret(
  tx: Tx,
  clientId: string,
): Promise<{ client: ClientRecord; clientSecret: string }> {
  const secret = newClientSecret();
  const client = await lockServiceAccount(tx, clientId);
  return { client, clientSecret: await rotateClientSecret(tx, clientId, secret) };
}

// The client goes; its principal is disabled, unlinked and kept. A client
// whose principal is already gone (unlinked or relinked elsewhere) is removed
// all the same, so it can always be cleaned up: principalId is then null.
export async function deleteServiceAccount(
  tx: Tx,
  clientId: string,
): Promise<{ client: ClientRecord; principalId: string | null }> {
  const client = await lockServiceAccount(tx, clientId);
  const retired = await retireServicePrincipal(tx, clientId);
  await removeClient(tx, clientId);
  return { client, principalId: retired?.after.id ?? null };
}

export type ServiceAccountView = {
  clientId: string;
  name: string | null;
  description: string | null;
  authMethod: string;
  scopes: string[];
  status: "enabled" | "disabled";
  principalId: string | null;
  principalStatus: string | null;
  createdAt: Date | null;
  lastUsedAt: Date | null;
};

// Never the secret or its hash.
export async function listServiceAccounts(
  db: Db | Tx,
  options: { status?: "enabled" | "disabled" } = {},
): Promise<ServiceAccountView[]> {
  const rows = await db
    .select({
      clientId: oauthClient.clientId,
      name: oauthClient.name,
      description: oauthClient.description,
      authMethod: oauthClient.tokenEndpointAuthMethod,
      scopes: oauthClient.clientCredentialsScopes,
      disabled: oauthClient.disabled,
      principalId: principalTable.id,
      principalStatus: principalTable.status,
      createdAt: oauthClient.createdAt,
      lastUsedAt: oauthClient.lastUsedAt,
    })
    .from(oauthClient)
    .leftJoin(
      principalTable,
      and(eq(principalTable.issuer, BUILTIN_ISSUER), eq(principalTable.subject, oauthClient.clientId)),
    )
    .where(
      and(
        eq(oauthClient.kind, "service"),
        options.status === undefined
          ? undefined
          : options.status === "disabled"
            ? eq(oauthClient.disabled, true)
            : sql`coalesce(${oauthClient.disabled}, false) = false`,
      ),
    )
    .orderBy(asc(oauthClient.createdAt), asc(oauthClient.id));
  return rows.map(({ disabled, ...row }) => ({
    ...row,
    authMethod: row.authMethod ?? "client_secret_basic",
    scopes: row.scopes ?? [],
    status: disabled ? "disabled" : "enabled",
  }));
}

// Service accounts' principals and their statuses, by client id, for the
// admin API's presentation of clients.
export async function servicePrincipalsOf(
  db: Db | Tx,
  clientIds: readonly string[],
): Promise<Map<string, { id: string; status: string }>> {
  const found = new Map<string, { id: string; status: string }>();
  if (!clientIds.length) return found;
  const rows = await db
    .select({ id: principalTable.id, status: principalTable.status, subject: principalTable.subject })
    .from(principalTable)
    .where(
      and(
        eq(principalTable.issuer, BUILTIN_ISSUER),
        eq(principalTable.kind, "service"),
        inArray(principalTable.subject, [...clientIds]),
      ),
    );
  for (const row of rows) found.set(row.subject, { id: row.id, status: row.status });
  return found;
}
