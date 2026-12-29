import { createHash, randomBytes } from "node:crypto";
import { createLocalJWKSet, decodeProtectedHeader, errors, type JWK, jwtVerify } from "jose";
import { tenantAddressKey, tenantSlug } from "../../core/auth/public.js";
import type { CompanyApp } from "../../db/schema/companySignIn.js";
import {
  DocumentFetchError,
  type DocumentRequest,
  fetchPublicDocument,
  type PublicDocument,
} from "../../http/publicDocument.js";
import { appsFrom } from "./apps.js";

// The OpenID Connect client this server is at a company's own provider: the
// authorization code flow with PKCE, a state and a nonce. The company gives the
// provider's address, so everything goes through src/http/publicDocument.ts:
// https, public addresses only (and IDP_COMPANY_SIGN_IN_CIDRS), no redirect
// followed, a deadline and a size limit. Nothing a provider answers is logged
// or shown but the fixed reasons below.

export type ProviderFetch = (url: string, request?: DocumentRequest) => Promise<PublicDocument>;

const DOCUMENT_MAX_BYTES = 256 * 1024;
const DEADLINE_MS = 8_000;

export const providerFetch =
  (allowedCidrs: () => readonly string[]): ProviderFetch =>
  (url, request) =>
    fetchPublicDocument(url, {
      maxBytes: DOCUMENT_MAX_BYTES,
      deadlineMs: DEADLINE_MS,
      allowedCidrs: allowedCidrs(),
      ...(request ? { request } : {}),
    });

// Why a provider could not be used. message is written here, and safe to log
// and to show an administrator.
export class ProviderProblem extends Error {}

// Signed with a key only the provider has. A shared-secret signature (HS256) or
// none is never taken.
const ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "Ed25519",
];
const CLOCK_TOLERANCE_S = 60;
const FRESH_MS = 5 * 60_000;
// How soon a key nobody knows may make the keys be fetched again.
const REFETCH_KEYS_MS = 30_000;
const CACHED_MAX = 500;
export const SCOPE = "openid email profile";

export type Provider = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  userinfoEndpoint: string | null;
  // Whether its answers name it (RFC 9207), so that one that doesn't is refused.
  namesItself: boolean;
  basicAuth: boolean;
};

export type Client = { issuer: string; clientId: string; clientSecret: string | null };

export type Person = {
  subject: string;
  // Only when the provider says that it checked it. Lowercase, ASCII.
  verifiedEmail: string | null;
  // For the person to recognise themselves by. Not checked by anybody.
  shownAs: string;
  // When they last proved themselves there, if it says.
  signedInAt: Date | null;
  // Their apps at the company. Null when not asked for, or not sent.
  apps: CompanyApp[] | null;
};

// Lowercasing turns some other letters into plain ones (the Kelvin sign into k).
const ASCII = /^[\x21-\x7e]+$/;

// Google calls an address elsewhere verified when somebody once made a personal
// account with it. It speaks for its own, and for a Workspace's people (hd).
const vouchesFor = (issuer: string, email: string, claims: Record<string, unknown>) =>
  issuer !== "https://accounts.google.com" || /@gmail\.com$/i.test(email) || typeof claims.hd === "string";

const WELL_KNOWN = "/.well-known/openid-configuration";

// The issuer as someone may paste it: with or without the last slash, or the
// address of its discovery document.
export function typedIssuer(raw: string): URL {
  const bad = (reason: string) => new ProviderProblem(reason);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw bad("the address is not a URL");
  }
  if (url.pathname.endsWith(WELL_KNOWN)) url.pathname = url.pathname.slice(0, -WELL_KNOWN.length);
  if (url.protocol !== "https:") throw bad("the address must start with https://");
  if (url.username || url.password || url.search || url.hash) {
    throw bad("the address must have no user name, query or fragment");
  }
  return url;
}

const withoutSlash = (value: string) => value.replace(/\/$/, "");

async function getJson(
  fetcher: ProviderFetch,
  what: string,
  url: string,
  request?: DocumentRequest,
): Promise<Record<string, unknown>> {
  let res: PublicDocument;
  try {
    res = await fetcher(url, request);
  } catch (err) {
    if (!(err instanceof DocumentFetchError)) throw err;
    throw new ProviderProblem(`${what}: ${err.message}`);
  }
  if (res.status !== 200) throw new ProviderProblem(`${what}: answered ${res.status}`);
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    throw new ProviderProblem(`${what}: not JSON`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new ProviderProblem(`${what}: not a JSON object`);
  }
  return json as Record<string, unknown>;
}

function endpoint(doc: Record<string, unknown>, name: string): string {
  const value = doc[name];
  if (typeof value === "string" && value.length <= 2000) {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url.href;
    } catch {
      // Said below.
    }
  }
  throw new ProviderProblem(`its discovery document has no usable ${name}`);
}

const listed = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];

// The provider's discovery document. The issuer it names is the one asked for,
// to the letter but for a last slash, and it is that spelling its tokens carry.
export async function discover(fetcher: ProviderFetch, asked: string): Promise<Provider> {
  const url = typedIssuer(asked);
  const doc = await getJson(fetcher, "discovery", `${withoutSlash(url.href)}${WELL_KNOWN}`);
  if (typeof doc.issuer !== "string" || withoutSlash(doc.issuer) !== withoutSlash(url.href)) {
    throw new ProviderProblem("its discovery document names another issuer");
  }
  const types = listed(doc.response_types_supported);
  if (types.length > 0 && !types.includes("code")) {
    throw new ProviderProblem("it does not offer the authorization code flow");
  }
  const signed = listed(doc.id_token_signing_alg_values_supported);
  if (signed.length > 0 && !signed.some((alg) => ALGORITHMS.includes(alg))) {
    throw new ProviderProblem("it signs with a shared secret only; give its application a signing key");
  }
  const methods = listed(doc.token_endpoint_auth_methods_supported);
  return {
    issuer: doc.issuer,
    authorizationEndpoint: endpoint(doc, "authorization_endpoint"),
    tokenEndpoint: endpoint(doc, "token_endpoint"),
    jwksUri: endpoint(doc, "jwks_uri"),
    userinfoEndpoint: doc.userinfo_endpoint === undefined ? null : endpoint(doc, "userinfo_endpoint"),
    namesItself: doc.authorization_response_iss_parameter_supported === true,
    // Basic is what a provider that says nothing takes.
    basicAuth: methods.length === 0 || methods.includes("client_secret_basic"),
  };
}

export const newVerifier = () => randomBytes(32).toString("base64url");

export function authorizationUrl(
  provider: Provider,
  input: {
    clientId: string;
    redirectUri: string;
    state: string;
    nonce: string;
    codeVerifier: string;
    // The application asked for a fresh sign-in.
    prompt: "login" | null;
    maxAge: string | null;
    // One scope more, for the list of the person's apps.
    appsScope: string | null;
  },
): string {
  const url = new URL(provider.authorizationEndpoint);
  const set = (name: string, value: string) => url.searchParams.set(name, value);
  set("response_type", "code");
  set("client_id", input.clientId);
  set("redirect_uri", input.redirectUri);
  set("scope", input.appsScope ? `${SCOPE} ${input.appsScope}` : SCOPE);
  set("state", input.state);
  set("nonce", input.nonce);
  set("code_challenge", createHash("sha256").update(input.codeVerifier).digest("base64url"));
  set("code_challenge_method", "S256");
  if (input.prompt) set("prompt", input.prompt);
  if (input.maxAge) set("max_age", input.maxAge);
  return url.href;
}

type Cached<T> = { at: number; value: Promise<T> };

// Discovery documents and keys, kept five minutes for each company: one never
// reads what another's address answered.
export class Providers {
  private readonly documents = new Map<string, Cached<Provider>>();
  private readonly keys = new Map<string, Cached<JWK[]>>();

  constructor(
    private readonly fetcher: ProviderFetch,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private cached<T>(
    map: Map<string, Cached<T>>,
    of: string,
    maxAgeMs: number,
    load: () => Promise<T>,
  ): Promise<T> {
    const key = `${tenantAddressKey()} ${of}`;
    const held = map.get(key);
    if (held && this.now() - held.at < maxAgeMs) return held.value;
    if (map.size >= CACHED_MAX) map.delete(map.keys().next().value as string);
    const entry = { at: this.now(), value: load() };
    map.set(key, entry);
    // A failure is not kept: the next person tries again.
    entry.value.catch(() => {
      if (map.get(key) === entry) map.delete(key);
    });
    return entry.value;
  }

  // Asks the provider itself: what an administrator is saving.
  check(issuer: string): Promise<Provider> {
    return discover(this.fetcher, issuer);
  }

  of(issuer: string): Promise<Provider> {
    return this.cached(this.documents, issuer, FRESH_MS, async () => {
      const provider = await discover(this.fetcher, issuer);
      if (provider.issuer !== issuer) throw new ProviderProblem("its issuer changed");
      return provider;
    });
  }

  private keysOf(uri: string, maxAgeMs: number): Promise<JWK[]> {
    return this.cached(this.keys, uri, maxAgeMs, async () => {
      const doc = await getJson(this.fetcher, "keys", uri);
      if (!Array.isArray(doc.keys) || doc.keys.length > 100)
        throw new ProviderProblem("keys: no usable list");
      return (doc.keys as unknown[]).filter(
        (k): k is JWK =>
          k !== null &&
          typeof k === "object" &&
          ["RSA", "EC", "OKP"].includes(String((k as JWK).kty)) &&
          !("d" in k),
      );
    });
  }

  // Trades the code for the person it was given for.
  async personOf(
    client: Client,
    input: { code: string; codeVerifier: string; redirectUri: string; nonce: string; appsAsked: boolean },
  ): Promise<Person> {
    const provider = await this.of(client.issuer);
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });
    const headers: Record<string, string> = {};
    if (client.clientSecret !== null && provider.basicAuth) {
      // RFC 6749 section 2.3.1: each part form-encoded first.
      const part = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
      const pair = `${part(client.clientId)}:${part(client.clientSecret)}`;
      headers.authorization = `Basic ${Buffer.from(pair).toString("base64")}`;
    } else {
      form.set("client_id", client.clientId);
      if (client.clientSecret !== null) form.set("client_secret", client.clientSecret);
    }
    const tokens = await getJson(this.fetcher, "token", provider.tokenEndpoint, { headers, form });
    if (typeof tokens.id_token !== "string" || tokens.id_token.length > 32 * 1024) {
      throw new ProviderProblem("token: no ID token");
    }
    const claims = await this.verified(tokens.id_token, client, provider, input.nonce);
    const subject = claims.sub as string;
    let profile: Record<string, unknown> = claims;
    let apps = input.appsAsked ? claims.apps : undefined;
    const wanted = { email: claims.email === undefined, apps: input.appsAsked && !Array.isArray(apps) };
    if (
      (wanted.email || wanted.apps) &&
      provider.userinfoEndpoint &&
      typeof tokens.access_token === "string" &&
      /^[\x21-\x7e]{1,16384}$/.test(tokens.access_token)
    ) {
      const more = await getJson(this.fetcher, "userinfo", provider.userinfoEndpoint, {
        headers: { authorization: `Bearer ${tokens.access_token}` },
      }).catch((err: unknown) => {
        // The person is known without it.
        if (err instanceof ProviderProblem) {
          console.warn(`idp: company sign-in: ${tenantSlug()}: went on without ${err.message}`);
          return null;
        }
        throw err;
      });
      // OpenID Connect Core 5.3.2: one about somebody else is not used.
      if (more?.sub === subject) {
        // The address and whether it was checked come from one answer, never half from each.
        if (wanted.email) {
          profile = { ...more, ...claims, email: more.email, email_verified: more.email_verified };
        }
        if (wanted.apps) apps = more.apps;
      }
    }
    const kept = appsFrom(apps);
    // Counts only: what the list says is the person's.
    if (input.appsAsked && !kept?.length) {
      const why = Array.isArray(apps) ? `${apps.length} sent, none usable` : "no apps claim that is a list";
      console.warn(`idp: company sign-in: ${tenantSlug()}: asked for apps: ${why}`);
    }
    const email =
      typeof profile.email === "string" && /^[^\s@]{1,64}@[^\s@]{1,190}$/.test(profile.email)
        ? profile.email
        : null;
    const name = [email, profile.preferred_username, profile.name].find(
      (v): v is string => typeof v === "string" && v.trim() !== "",
    );
    return {
      subject,
      verifiedEmail:
        profile.email_verified === true &&
        email &&
        ASCII.test(email) &&
        vouchesFor(client.issuer, email, claims)
          ? email.toLowerCase()
          : null,
      signedInAt: typeof claims.auth_time === "number" ? new Date(claims.auth_time * 1000) : null,
      shownAs: (name ?? subject)
        .replace(/[\p{C}\s]+/gu, " ")
        .trim()
        .slice(0, 100),
      apps: kept,
    };
  }

  private async verified(token: string, client: Client, provider: Provider, nonce: string) {
    const check = async (keys: JWK[]) => {
      const { payload } = await jwtVerify(token, createLocalJWKSet({ keys }), {
        algorithms: ALGORITHMS,
        issuer: client.issuer,
        audience: client.clientId,
        requiredClaims: ["iss", "sub", "aud", "exp", "iat"],
        clockTolerance: CLOCK_TOLERANCE_S,
        currentDate: new Date(this.now()),
      });
      return payload;
    };
    try {
      decodeProtectedHeader(token);
      let payload: Awaited<ReturnType<typeof check>>;
      try {
        payload = await check(await this.keysOf(provider.jwksUri, FRESH_MS));
      } catch (err) {
        // A key it began to use since.
        if (!(err instanceof errors.JWKSNoMatchingKey)) throw err;
        payload = await check(await this.keysOf(provider.jwksUri, REFETCH_KEYS_MS));
      }
      if (payload.nonce !== nonce) throw new ProviderProblem("ID token: another sign-in's");
      const several = Array.isArray(payload.aud) && payload.aud.length > 1;
      if ((several || payload.azp !== undefined) && payload.azp !== client.clientId) {
        throw new ProviderProblem("ID token: for another client");
      }
      if (typeof payload.sub !== "string" || payload.sub === "" || payload.sub.length > 255) {
        throw new ProviderProblem("ID token: no usable subject");
      }
      return payload as Record<string, unknown>;
    } catch (err) {
      if (err instanceof ProviderProblem) throw err;
      // jose's codes are its own words, such as ERR_JWT_EXPIRED. Never the token.
      throw new ProviderProblem(
        `ID token: ${err instanceof errors.JOSEError ? err.code : "could not be checked"}`,
      );
    }
  }
}
