import { asc, eq, inArray, like } from "drizzle-orm";
import type { Db, Tx } from "../db/client.js";
import { verification } from "../db/schema/auth.js";
import {
  oauthAccessToken,
  oauthClient,
  oauthClientResource,
  oauthConsent,
  oauthRefreshToken,
} from "../db/schema/idp.js";
import { AuthorizationCodeValue, OIDC_SCOPES } from "./grant.js";
import { hashSecret, newClientId, newClientSecret } from "./secrets.js";

// The authorization server's clients, registered by an admin: `olliefms idp
// client …` and IDP_CLIENTS_FILE (src/idp/clientsFile.ts). The plugin's own
// client endpoints are disabled; its rows are written here.
//
// Every client uses the authorization code grant with PKCE (S256), may refresh
// with offline_access, is linked to the API resource and to nothing else, and
// may end its sessions (RP-initiated logout). The client credentials grant is
// for service accounts, which a later item registers. A confidential client's
// secret is stored hashed (src/idp/secrets.ts) and shown once.

export const AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

export type ClientSpec = {
  name: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  authMethod: AuthMethod;
  // The wire names the client may ask for, OpenID Connect scopes included,
  // or null for any the server offers. The user's entitlement caps both.
  scopes: string[] | null;
  // Consent is not asked for: a client of the operator's own.
  firstParty: boolean;
};

export class ClientSpecProblem extends Error {}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const URI_MAX = 2000;

// A redirect URI the plugin will accept: absolute https, or http on a loopback
// address (a native client, RFC 8252 §7.3). No fragment, no user information.
export function checkRedirectUri(value: string): { loopback: boolean } {
  if (value.length > URI_MAX || value.includes("#"))
    throw new ClientSpecProblem("redirect URIs need no fragment");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ClientSpecProblem("a redirect URI must be an absolute URL");
  }
  if (url.username || url.password)
    throw new ClientSpecProblem("a redirect URI must not hold user information");
  if (url.protocol === "https:") return { loopback: false };
  if (url.protocol === "http:" && LOOPBACK.has(url.hostname)) return { loopback: true };
  throw new ClientSpecProblem("a redirect URI must be https, or http on localhost, 127.0.0.1 or [::1]");
}

// What the plugin reads from a client row.
function columns(spec: ClientSpec) {
  const loopback = spec.redirectUris.map((uri) => checkRedirectUri(uri).loopback);
  for (const uri of spec.postLogoutRedirectUris) checkRedirectUri(uri);
  if (!spec.redirectUris.length) throw new ClientSpecProblem("a client needs at least one redirect URI");
  return {
    name: spec.name,
    redirectUris: [...new Set(spec.redirectUris)],
    postLogoutRedirectUris: [...new Set(spec.postLogoutRedirectUris)],
    tokenEndpointAuthMethod: spec.authMethod,
    // Loopback redirects are a native client's; the plugin refuses http for web ones.
    applicationType: loopback.some(Boolean) ? "native" : "web",
    scopes: spec.scopes === null ? null : [...new Set([...OIDC_SCOPES, ...spec.scopes])],
    skipConsent: spec.firstParty,
    enableEndSession: true,
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    requirePKCE: true,
    clientCredentialsScopes: [],
    subjectType: "public",
    dpopBoundAccessTokens: false,
  };
}

export type Registered = { clientId: string; clientSecret: string | null };

// A new client, linked to the API resource. The plugin seeds that resource
// when its instance is first used, so the caller resolves the instance first.
// secret: the plaintext to store hashed; generated when not given.
export async function registerClient(
  tx: Tx,
  apiResource: string,
  spec: ClientSpec,
  given: { clientId?: string; clientSecret?: string } = {},
): Promise<Registered> {
  const clientId = given.clientId ?? newClientId();
  const clientSecret = spec.authMethod === "none" ? null : (given.clientSecret ?? newClientSecret());
  const now = new Date();
  await tx.insert(oauthClient).values({
    clientId,
    clientSecret: clientSecret === null ? null : hashSecret(clientSecret),
    disabled: false,
    ...columns(spec),
    createdAt: now,
    updatedAt: now,
  });
  await tx.insert(oauthClientResource).values({ clientId, resourceId: apiResource, createdAt: now });
  return { clientId, clientSecret };
}

export type ClientRecord = {
  clientId: string;
  name: string | null;
  authMethod: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  scopes: string[] | null;
  firstParty: boolean;
  disabled: boolean;
  createdAt: Date | null;
};

const RECORD = {
  clientId: oauthClient.clientId,
  name: oauthClient.name,
  authMethod: oauthClient.tokenEndpointAuthMethod,
  redirectUris: oauthClient.redirectUris,
  postLogoutRedirectUris: oauthClient.postLogoutRedirectUris,
  scopes: oauthClient.scopes,
  firstParty: oauthClient.skipConsent,
  disabled: oauthClient.disabled,
  createdAt: oauthClient.createdAt,
};

const present = (row: {
  clientId: string;
  name: string | null;
  authMethod: string | null;
  redirectUris: string[];
  postLogoutRedirectUris: string[] | null;
  scopes: string[] | null;
  firstParty: boolean | null;
  disabled: boolean | null;
  createdAt: Date | null;
}): ClientRecord => ({
  ...row,
  authMethod: row.authMethod ?? "client_secret_basic",
  postLogoutRedirectUris: row.postLogoutRedirectUris ?? [],
  firstParty: row.firstParty === true,
  disabled: row.disabled === true,
});

// A client as the CLI and the admin API show it. Never the secret or its hash.
export const presentClient = (c: ClientRecord) => ({
  clientId: c.clientId,
  name: c.name,
  type: c.authMethod === "none" ? ("public" as const) : ("confidential" as const),
  authMethod: c.authMethod,
  redirectUris: c.redirectUris,
  postLogoutRedirectUris: c.postLogoutRedirectUris,
  scopes: c.scopes,
  firstParty: c.firstParty,
  status: c.disabled ? ("disabled" as const) : ("enabled" as const),
  createdAt: c.createdAt,
});

// Never the secret's hash.
export async function listClients(db: Db | Tx): Promise<ClientRecord[]> {
  return (await db.select(RECORD).from(oauthClient).orderBy(asc(oauthClient.createdAt))).map(present);
}

// The client row, locked for the change, or undefined.
export async function lockClient(tx: Tx, clientId: string): Promise<ClientRecord | undefined> {
  const [row] = await tx
    .select(RECORD)
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .for("update");
  return row ? present(row) : undefined;
}

// Ends every grant the client holds: its refresh tokens (and the access-token
// rows that point at them). Access tokens already issued are JWTs and run out.
// The client row stays update-locked until the caller commits, and every change
// to it moves updated_at, so a grant the authorization server writes meanwhile
// is deleted here or refused when it is confirmed (src/idp/issuance.ts).
async function dropGrants(tx: Tx, clientId: string): Promise<number> {
  await tx
    .select({ id: oauthClient.id })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .for("update");
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.clientId, clientId));
  const rows = await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.clientId, clientId))
    .returning({ id: oauthRefreshToken.id });
  return rows.length;
}

// Removes the client with its tokens, unspent codes, consents and resource link.
export async function removeClient(
  tx: Tx,
  clientId: string,
): Promise<{ refreshTokens: number; codes: number }> {
  const refreshTokens = await dropGrants(tx, clientId);
  const codes = await dropCodes(tx, clientId);
  await tx.delete(oauthClient).where(eq(oauthClient.clientId, clientId));
  return { refreshTokens, codes };
}

// Disabling refuses the client at authorize and token, and ends its refresh
// tokens and unspent codes so enabling it again restores none of them.
// Enabling drops unspent codes too: one minted while the disable committed is
// refused at the token endpoint while the client is disabled, and must not be
// spent after a quick enable. Consents survive both: only removing the client,
// a seed-file change of its method or redirect URIs, and a user's disable end
// them.
export async function setClientDisabled(
  tx: Tx,
  clientId: string,
  disabled: boolean,
): Promise<{ changed: boolean; refreshTokens: number; codes: number }> {
  const [before] = await tx
    .select({ disabled: oauthClient.disabled })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId));
  const changed = (before?.disabled === true) !== disabled;
  await tx
    .update(oauthClient)
    .set({ disabled, updatedAt: new Date() })
    .where(eq(oauthClient.clientId, clientId));
  const refreshTokens = disabled ? await dropGrants(tx, clientId) : 0;
  return { changed, refreshTokens, codes: await dropCodes(tx, clientId) };
}

// A new secret, in force at once; the old one stops working. Grants stay.
export async function rotateClientSecret(tx: Tx, clientId: string, given?: string): Promise<string> {
  const secret = given ?? newClientSecret();
  await tx
    .update(oauthClient)
    .set({ clientSecret: hashSecret(secret), updatedAt: new Date() })
    .where(eq(oauthClient.clientId, clientId));
  return secret;
}

// The seed file's update of an existing client: its registration as the file
// states it. Its disabled flag is the admin's and stays. A change of how the
// client authenticates, or of where its codes may go, is a different client to
// the user: its grants (refresh tokens, consents and codes not yet spent) end.
// A new secret alone keeps them, as `idp client rotate-secret` does.
export async function updateClient(
  tx: Tx,
  clientId: string,
  spec: ClientSpec,
  secret: string | null,
  options: { dropGrants: boolean },
): Promise<{ refreshTokens: number; consents: number; codes: number }> {
  await tx
    .update(oauthClient)
    .set({
      ...columns(spec),
      clientSecret: secret === null ? null : hashSecret(secret),
      updatedAt: new Date(),
    })
    .where(eq(oauthClient.clientId, clientId));
  if (!options.dropGrants) return { refreshTokens: 0, consents: 0, codes: 0 };
  const refreshTokens = await dropGrants(tx, clientId);
  const consents = await tx
    .delete(oauthConsent)
    .where(eq(oauthConsent.clientId, clientId))
    .returning({ id: oauthConsent.id });
  return { refreshTokens, consents: consents.length, codes: await dropCodes(tx, clientId) };
}

// The client's authorization codes not yet spent. The plugin stores them in the
// verification table, which the legacy instance shares, as JSON naming the
// client (src/idp/grant.ts, AuthorizationCodeValue); only a row that parses as
// one of this client's codes is deleted.
async function dropCodes(tx: Tx, clientId: string): Promise<number> {
  const rows = await tx
    .select({ id: verification.id, value: verification.value })
    .from(verification)
    .where(like(verification.value, '%"authorization_code"%'));
  const ids = rows
    .filter((row) => {
      try {
        const parsed = AuthorizationCodeValue.safeParse(JSON.parse(row.value));
        return parsed.success && parsed.data.query.client_id === clientId;
      } catch {
        return false;
      }
    })
    .map((row) => row.id);
  if (ids.length) await tx.delete(verification).where(inArray(verification.id, ids));
  return ids.length;
}

// What the seed file compares, to change only what differs.
export async function storedSpec(tx: Tx, clientId: string) {
  const [row] = await tx.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)).for("update");
  return row;
}

export const specColumns = columns;
