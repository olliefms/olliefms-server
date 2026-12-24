import {
  createLocalJWKSet,
  decodeJwt,
  decodeProtectedHeader,
  errors,
  type JWK,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from "jose";
import { addressKeyOf, onTenantGone } from "../../tenancy/urls.js";
import { type IssuerAlgorithm, type IssuerConfig, jwksUrlProblem } from "./issuerConfig.js";
import { fromWire } from "./prefix.js";
import { allScopes, type Scope } from "./scopes.js";

// The verifier for the one trusted issuer. It reads a bearer value and answers
// with the token's identity and scopes, or why it is refused. It never logs or
// returns any part of a token: a refusal carries one of the fixed descriptions
// below. Principal lookup and the HTTP answer belong to the caller.

export const MAX_TOKEN_LENGTH = 8 * 1024;
const MAX_KID_LENGTH = 256;

// The fixed error_description values. Nothing from the token is ever added.
export type InvalidTokenReason =
  | "token too large"
  | "malformed token"
  | "wrong issuer"
  | "algorithm not allowed"
  | "missing key id"
  | "unknown signing key"
  | "invalid signature"
  | "token expired"
  | "token not yet valid"
  | "token issued in the future"
  | "wrong audience"
  | "missing required claim"
  | "invalid claims"
  | "token type not accepted"
  | "missing subject"
  | "missing client"
  | "client mismatch"
  | "client not allowed"
  | "no scope claim"
  | "malformed scope claim"
  // Not the verifier's: a route that asks for a sign-in since the last sign-out
  // everywhere (src/core/auth/signedOut.ts).
  | "signed out since this token was issued"
  | "invalid token";

// Profile claims as the token carries them, unchecked: provisioning reads them,
// for display and for linking by verified email, and checks each type itself.
// They grant nothing.
export type TokenProfile = {
  email: unknown;
  emailVerified: unknown;
  preferredUsername: unknown;
  name: unknown;
};

export type VerifiedToken = {
  issuer: string;
  subject: string;
  clientId: string;
  // Catalog names, prefix stripped, in catalog order. May be empty.
  scopes: Scope[];
  // iat, when the token has one.
  issuedAt?: Date;
  // sid: the sign-in it came from. An issuer may leave it out.
  sessionId?: string;
  expiresAt: Date;
  profile: TokenProfile;
};

export type VerifyResult =
  | { ok: true; token: VerifiedToken }
  | { ok: false; error: "invalid_token"; reason: InvalidTokenReason }
  // No usable key set: the issuer's keys could not be fetched and no last-good
  // set is young enough. The token was not judged.
  | { ok: false; error: "unavailable"; retryAfterSeconds: number };

// What a session's id is here, so that nothing else reaches a query.
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const B64URL = /^[A-Za-z0-9_-]+$/;
const B64URL_OR_EMPTY = /^[A-Za-z0-9_-]*$/;

// --- Keys -------------------------------------------------------------------

export type KeyLookup =
  | { kind: "keys"; getKey: JWTVerifyGetKey }
  | { kind: "unknown" }
  | { kind: "unavailable"; retryAfterSeconds: number };

// Where the verifier's keys come from. The external issuer's keys are fetched
// (RemoteJwks). A built-in issuer can hand over an in-process set instead.
export interface KeySource {
  lookup(kid: string, alg: IssuerAlgorithm): Promise<KeyLookup>;
}

const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k", "priv"] as const;

// AKP is the type of an ML-DSA key.
const KEY_TYPES = new Set(["RSA", "EC", "OKP", "AKP"]);

// A published key the verifier may use: asymmetric, public only, for
// signatures, with a kid. Anything else is dropped from the set.
export function usableKey(entry: unknown): entry is JWK & { kid: string; kty: string } {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const jwk = entry as Record<string, unknown>;
  if (typeof jwk.kty !== "string" || !KEY_TYPES.has(jwk.kty)) return false;
  if (typeof jwk.kid !== "string" || jwk.kid === "" || jwk.kid.length > MAX_KID_LENGTH) return false;
  if (jwk.use !== undefined && jwk.use !== "sig") return false;
  return PRIVATE_MEMBERS.every((member) => !(member in jwk));
}

const CURVES: Partial<Record<IssuerAlgorithm, readonly string[]>> = {
  ES256: ["P-256"],
  ES384: ["P-384"],
  ES512: ["P-521"],
  EdDSA: ["Ed25519", "Ed448"],
};

// Whether a key of this type can verify this algorithm. A key that names its
// own alg must name this one.
export function keyFits(jwk: JWK, alg: IssuerAlgorithm): boolean {
  if (jwk.alg !== undefined && jwk.alg !== alg) return false;
  if (alg.startsWith("RS") || alg.startsWith("PS")) return jwk.kty === "RSA";
  // An ML-DSA key must name its algorithm: nothing else in it does.
  if (alg.startsWith("ML-DSA-")) return jwk.kty === "AKP" && jwk.alg === alg;
  const curves = CURVES[alg];
  const kty = alg === "EdDSA" ? "OKP" : "EC";
  return jwk.kty === kty && typeof jwk.crv === "string" && !!curves?.includes(jwk.crv);
}

type KeySet = { keys: JWK[]; fetchedAt: number; getKey: JWTVerifyGetKey };

export function keySet(keys: JWK[], fetchedAt: number): KeySet {
  return { keys, fetchedAt, getKey: createLocalJWKSet({ keys }) };
}

function lookupIn(set: KeySet, kid: string, alg: IssuerAlgorithm): KeyLookup {
  const fits = set.keys.some((jwk) => jwk.kid === kid && keyFits(jwk, alg));
  return fits ? { kind: "keys", getKey: set.getKey } : { kind: "unknown" };
}

// A set held for the life of the process, for an issuer in the same process.
export class StaticKeys implements KeySource {
  private readonly set: KeySet;
  constructor(keys: unknown[]) {
    this.set = keySet(keys.filter(usableKey), 0);
  }
  async lookup(kid: string, alg: IssuerAlgorithm): Promise<KeyLookup> {
    return lookupIn(this.set, kid, alg);
  }
}

export const JWKS_FRESH_MS = 5 * 60_000;
export const JWKS_LAST_GOOD_MS = 10 * 60_000;
export const UNKNOWN_KID_REFETCH_MS = 30_000;
// After a failed fetch, no new one is tried for this long, whatever asks.
export const FETCH_FAILURE_BACKOFF_MS = 10_000;
export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_KEYS = 100;
export const FETCH_TIMEOUT_MS = 10_000;

export type RemoteJwksOptions = {
  issuer: string;
  // Null: from the issuer's discovery document.
  jwksUri: string | null;
  fetch?: typeof fetch;
  // Milliseconds since the epoch.
  now?: () => number;
  fetchTimeoutMs?: number;
  // Receives a fixed message naming the stage and the cause. Never a token.
  log?: (message: string) => void;
};

// A fetch that did not yield a document. message is safe to log. transient
// is true for what may pass on its own: no answer, a timeout, or a 5xx.
export class FetchFailed extends Error {
  constructor(
    message: string,
    readonly transient = false,
    readonly status?: number,
  ) {
    super(message);
  }
}

export type FetchJsonOptions = {
  maxBytes?: number;
  // Sent as they are. The caller never logs them.
  headers?: Record<string, string>;
  // Refuse any media type but application/json (parameters allowed).
  requireJsonType?: boolean;
};

const isJsonType = (value: string | null) =>
  (value ?? "").split(";")[0]?.trim().toLowerCase() === "application/json";

// Reads a JSON document without following redirects, within a time and size
// limit. Any failure throws FetchFailed with a message safe to log.
export async function fetchJson(
  fetchFn: typeof fetch,
  url: string,
  timeoutMs: number,
  options: FetchJsonOptions = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? MAX_DOCUMENT_BYTES;
  let res: Response;
  try {
    res = await fetchFn(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json", ...options.headers },
    });
  } catch {
    throw new FetchFailed("request failed or timed out", true);
  }
  try {
    if (res.status !== 200) {
      throw new FetchFailed(`status ${res.status}`, res.status >= 500, res.status);
    }
    if (options.requireJsonType && !isJsonType(res.headers.get("content-type"))) {
      throw new FetchFailed("not application/json");
    }
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > maxBytes) throw new FetchFailed("document too large");
    if (!res.body) throw new FetchFailed("empty document");
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        throw new FetchFailed("read failed or timed out", true);
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw new FetchFailed("document too large");
      chunks.push(chunk.value);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new FetchFailed("not JSON");
    }
  } finally {
    await res.body?.cancel().catch(() => {});
  }
}

// Where an issuer publishes its discovery document.
export const discoveryUrl = (issuer: string) =>
  `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;

// An issuer's discovery document, checked: its issuer must be the configured
// one exactly. The caller checks any URL it takes from it.
export async function fetchDiscovery(
  fetchFn: typeof fetch,
  issuer: string,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  const url = discoveryUrl(issuer);
  let doc: unknown;
  try {
    doc = await fetchJson(fetchFn, url, timeoutMs);
  } catch (err) {
    if (err instanceof FetchFailed) throw new FetchFailed(`discovery: ${err.message}`, err.transient);
    throw new FetchFailed("discovery: failed");
  }
  const meta = (doc && typeof doc === "object" && !Array.isArray(doc) ? doc : {}) as Record<string, unknown>;
  if (meta.issuer !== issuer) throw new FetchFailed("discovery: issuer does not match OIDC_ISSUER");
  return meta;
}

// The issuer's published keys, fetched on demand and cached. Fresh for five
// minutes; after that the set is still used, until it is ten minutes old, while
// a refetch runs behind the lookup. A lookup waits for a fetch only when there
// is no usable set, or for a kid the set does not hold, which starts a refetch
// at most once every 30 seconds across all kids. One fetch runs at a time.
// Nothing is fetched at construction, so boot never needs the issuer.
export class RemoteJwks implements KeySource {
  private set: KeySet | null = null;
  private discoveredUri: string | null = null;
  private inflight: Promise<void> | null = null;
  private lastFailureAt = Number.NEGATIVE_INFINITY;
  private lastUnknownRefetchAt = Number.NEGATIVE_INFINITY;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: RemoteJwksOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.fetchTimeoutMs ?? FETCH_TIMEOUT_MS;
    this.log = options.log ?? ((message) => console.error(message));
  }

  async lookup(kid: string, alg: IssuerAlgorithm): Promise<KeyLookup> {
    const cached = this.usable();
    if (!cached) await this.refresh();
    // Not awaited: a slow issuer must not delay a token the cached set can judge.
    else if (this.now() - cached.fetchedAt >= JWKS_FRESH_MS) void this.refresh();
    const usable = this.usable();
    if (!usable) return { kind: "unavailable", retryAfterSeconds: this.retryAfter() };
    const found = lookupIn(usable, kid, alg);
    if (found.kind === "keys" || usable.keys.some((jwk) => jwk.kid === kid)) return found;
    // A kid the set does not hold: perhaps a rotation. Waiting for a fetch that
    // is already running costs the issuer nothing. Starting one is throttled for
    // every kid together, so tokens with made-up kids cannot make the server fetch.
    if (!this.inflight) {
      if (this.now() - this.lastUnknownRefetchAt < UNKNOWN_KID_REFETCH_MS) return found;
      this.lastUnknownRefetchAt = this.now();
    }
    await this.refresh();
    const after = this.usable() ?? usable;
    return lookupIn(after, kid, alg);
  }

  private usable(): KeySet | null {
    return this.set && this.now() - this.set.fetchedAt < JWKS_LAST_GOOD_MS ? this.set : null;
  }

  private retryAfter(): number {
    const wait = this.lastFailureAt + FETCH_FAILURE_BACKOFF_MS - this.now();
    return Math.max(1, Math.ceil(wait / 1000));
  }

  // Never rejects: a refresh behind a lookup has nobody to hand an error to.
  private refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.now() - this.lastFailureAt < FETCH_FAILURE_BACKOFF_MS) return Promise.resolve();
    this.inflight = this.fetchKeys()
      .then((keys) => {
        this.set = keySet(keys, this.now());
      })
      .catch((err: unknown) => {
        this.lastFailureAt = this.now();
        // A moved jwks_uri is found again on the next attempt.
        this.discoveredUri = null;
        const cause = err instanceof FetchFailed ? err.message : "unexpected error";
        this.log(`issuer keys unavailable: ${cause}`);
      })
      // The log itself failing. The backoff is already set.
      .catch(() => {})
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async jwksUri(): Promise<string> {
    if (this.options.jwksUri) return this.options.jwksUri;
    if (this.discoveredUri) return this.discoveredUri;
    const { issuer } = this.options;
    const meta = await fetchDiscovery(this.fetchFn, issuer, this.timeoutMs);
    const uri = meta.jwks_uri;
    if (typeof uri !== "string" || jwksUrlProblem(uri, issuer) !== null) {
      throw new FetchFailed("discovery: jwks_uri is missing or not https");
    }
    this.discoveredUri = uri;
    return uri;
  }

  private async fetchKeys(): Promise<JWK[]> {
    const uri = await this.jwksUri();
    let doc: unknown;
    try {
      doc = await fetchJson(this.fetchFn, uri, this.timeoutMs);
    } catch (err) {
      throw new FetchFailed(`jwks: ${err instanceof FetchFailed ? err.message : "failed"}`);
    }
    const keys = (doc as { keys?: unknown } | null)?.keys;
    if (!Array.isArray(keys)) throw new FetchFailed("jwks: no keys array");
    if (keys.length > MAX_KEYS) throw new FetchFailed("jwks: too many keys");
    const usable = keys.filter(usableKey);
    // An empty set would refuse every token. Keep the last good one instead.
    if (usable.length === 0) throw new FetchFailed("jwks: no usable signing key");
    return usable;
  }
}

// How long a set read from the built-in issuer is used before it is read again,
// and how often a kid the set does not hold may make it be read again.
export const LOCAL_KEYS_FRESH_MS = 60_000;
export const LOCAL_UNKNOWN_KID_RELOAD_MS = 5_000;

// The keys of an issuer in the same process (the built-in identity provider):
// its published set, read from its own store by load, not fetched. Read when
// first needed, again once a minute, and again when a token names a kid the set
// does not hold (a rotation in another process), at most every 5 seconds across
// all kids, so tokens with made-up kids cannot make every request read it. A
// failed read keeps the last set; with none, the token is not judged (503).
export class LocalJwks implements KeySource {
  private set: KeySet | null = null;
  private inflight: Promise<void> | null = null;
  private lastUnknownReloadAt = Number.NEGATIVE_INFINITY;
  private lastFailureAt = Number.NEGATIVE_INFINITY;
  private readonly now: () => number;
  private readonly log: (message: string) => void;

  constructor(
    private readonly load: () => Promise<unknown[]>,
    options: { now?: () => number; log?: (message: string) => void } = {},
  ) {
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message) => console.error(message));
  }

  async lookup(kid: string, alg: IssuerAlgorithm): Promise<KeyLookup> {
    if (!this.set || this.now() - this.set.fetchedAt >= LOCAL_KEYS_FRESH_MS) await this.reload();
    const current = this.set;
    if (!current) return { kind: "unavailable", retryAfterSeconds: 1 };
    const found = lookupIn(current, kid, alg);
    if (found.kind === "keys" || current.keys.some((jwk) => jwk.kid === kid)) return found;
    if (!this.inflight) {
      if (this.now() - this.lastUnknownReloadAt < LOCAL_UNKNOWN_KID_RELOAD_MS) return found;
      this.lastUnknownReloadAt = this.now();
    }
    await this.reload();
    return lookupIn(this.set ?? current, kid, alg);
  }

  // Never rejects.
  private reload(): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.now() - this.lastFailureAt < FETCH_FAILURE_BACKOFF_MS && this.set) return Promise.resolve();
    this.inflight = this.load()
      .then((keys) => {
        this.set = keySet(keys.filter(usableKey), this.now());
      })
      .catch(() => {
        this.lastFailureAt = this.now();
        this.log("built-in issuer keys could not be read");
      })
      .catch(() => {})
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }
}

// --- Tokens -----------------------------------------------------------------

export type IssuerVerifierOptions = {
  scopePrefix: string;
  // Milliseconds since the epoch.
  now?: () => number;
};

const refuse = (reason: InvalidTokenReason): VerifyResult => ({ ok: false, error: "invalid_token", reason });

const AT_JWT = new Set(["at+jwt", "application/at+jwt"]);
const NEVER_TYP = new Set(["id+jwt", "application/id+jwt", "logout+jwt", "application/logout+jwt"]);

// jose's errors, each mapped explicitly. Anything else is a refusal too.
function joseReason(err: unknown): InvalidTokenReason {
  if (err instanceof errors.JWTExpired) return "token expired";
  if (err instanceof errors.JWTClaimValidationFailed) {
    if (err.reason === "missing") return "missing required claim";
    // The wrong type, so nothing can be said about the time it names.
    if (err.reason === "invalid") return "invalid claims";
    if (err.claim === "nbf") return "token not yet valid";
    if (err.claim === "iat") return "token issued in the future";
    if (err.claim === "aud") return "wrong audience";
    if (err.claim === "iss") return "wrong issuer";
    return "invalid claims";
  }
  if (err instanceof errors.JWSSignatureVerificationFailed) return "invalid signature";
  if (err instanceof errors.JOSEAlgNotAllowed) return "algorithm not allowed";
  if (err instanceof errors.JWKSNoMatchingKey) return "unknown signing key";
  if (err instanceof errors.JWSInvalid || err instanceof errors.JWTInvalid) return "malformed token";
  if (err instanceof errors.JOSENotSupported) return "malformed token";
  return "invalid token";
}

type ScopeClaim = { present: false } | { present: true; values: string[] } | { malformed: true };

function readScopeClaim(value: unknown, arrayAllowed: boolean): ScopeClaim {
  if (value === undefined) return { present: false };
  if (typeof value === "string") return { present: true, values: [value] };
  if (arrayAllowed && Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return { present: true, values: value };
  }
  return { malformed: true };
}

const optionalString = (value: unknown): string | null | false =>
  value === undefined ? null : typeof value === "string" && value !== "" ? value : false;

export class IssuerVerifier {
  private readonly now: () => number;
  constructor(
    private readonly config: IssuerConfig,
    private readonly keys: KeySource,
    private readonly options: IssuerVerifierOptions,
  ) {
    this.now = options.now ?? Date.now;
  }

  get issuer(): string {
    return this.config.issuer;
  }

  async verify(bearer: string): Promise<VerifyResult> {
    try {
      return await this.check(bearer);
    } catch {
      // Fails closed. The error is not logged: it may quote the token.
      return refuse("invalid token");
    }
  }

  private async check(bearer: string): Promise<VerifyResult> {
    const { config } = this;
    if (bearer.length > MAX_TOKEN_LENGTH) return refuse("token too large");
    const parts = bearer.split(".");
    const [head, body, signature] = parts;
    if (
      parts.length !== 3 ||
      head === undefined ||
      body === undefined ||
      signature === undefined ||
      !B64URL.test(head) ||
      !B64URL.test(body) ||
      !B64URL_OR_EMPTY.test(signature)
    ) {
      return refuse("malformed token");
    }
    let header: ReturnType<typeof decodeProtectedHeader>;
    let unverified: JWTPayload;
    try {
      header = decodeProtectedHeader(bearer);
      unverified = decodeJwt(bearer);
    } catch {
      return refuse("malformed token");
    }
    // Before anything is fetched: a token for another issuer costs nothing.
    if (unverified.iss !== config.issuer) return refuse("wrong issuer");
    const alg = header.alg;
    if (typeof alg !== "string" || !(config.algorithms as readonly string[]).includes(alg)) {
      return refuse("algorithm not allowed");
    }
    const kid = header.kid;
    if (typeof kid !== "string" || kid === "" || kid.length > MAX_KID_LENGTH) return refuse("missing key id");

    const found = await this.keys.lookup(kid, alg as IssuerAlgorithm);
    if (found.kind === "unavailable") {
      return { ok: false, error: "unavailable", retryAfterSeconds: found.retryAfterSeconds };
    }
    if (found.kind === "unknown") return refuse("unknown signing key");

    const nowMs = this.now();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(bearer, found.getKey, {
        algorithms: config.algorithms,
        issuer: config.issuer,
        audience: config.audiences,
        requiredClaims: ["exp", "sub", "aud", "iss"],
        clockTolerance: config.clockToleranceSeconds,
        currentDate: new Date(nowMs),
      }));
    } catch (err) {
      return refuse(joseReason(err));
    }
    if (typeof payload.iat === "number" && payload.iat > nowMs / 1000 + config.clockToleranceSeconds) {
      return refuse("token issued in the future");
    }
    if (typeof payload.exp !== "number") return refuse("missing required claim");
    // Too far off for a Date, which every use of expiresAt needs.
    const expiresAt = new Date(payload.exp * 1000);
    if (Number.isNaN(expiresAt.getTime())) return refuse("invalid claims");

    const typ = typeof header.typ === "string" ? header.typ.toLowerCase() : undefined;
    if (typ !== undefined && NEVER_TYP.has(typ)) return refuse("token type not accepted");
    if (config.requireAtJwt && (typ === undefined || !AT_JWT.has(typ)))
      return refuse("token type not accepted");

    if (typeof payload.sub !== "string" || payload.sub === "") return refuse("missing subject");

    const clientIdClaim = optionalString(payload.client_id);
    const azp = optionalString(payload.azp);
    if (clientIdClaim === false || azp === false) return refuse("missing client");
    const clientId = clientIdClaim ?? azp;
    if (clientId === null) return refuse("missing client");
    if (clientIdClaim !== null && azp !== null && clientIdClaim !== azp) return refuse("client mismatch");

    const claims = [readScopeClaim(payload.scope, false), readScopeClaim(payload.scp, true)];
    if (config.scopeClaim) claims.push(readScopeClaim(payload[config.scopeClaim], true));
    if (claims.some((claim) => "malformed" in claim)) return refuse("malformed scope claim");
    const values = claims.flatMap((claim) => ("present" in claim && claim.present ? claim.values : []));
    if (!claims.some((claim) => "present" in claim && claim.present)) return refuse("no scope claim");

    if (config.clientIds.length > 0 && !config.clientIds.includes(clientId))
      return refuse("client not allowed");

    const held = new Set<Scope>();
    for (const value of values) {
      for (const wire of value.split(" ")) {
        if (wire === "") continue;
        const scope = fromWire(wire, this.options.scopePrefix);
        if (scope) held.add(scope);
      }
    }
    return {
      ok: true,
      token: {
        issuer: config.issuer,
        subject: payload.sub,
        clientId,
        scopes: allScopes().filter((scope) => held.has(scope)),
        expiresAt,
        ...(typeof payload.iat === "number" ? { issuedAt: new Date(payload.iat * 1000) } : {}),
        ...(typeof payload.sid === "string" && UUID.test(payload.sid) ? { sessionId: payload.sid } : {}),
        profile: {
          email: payload.email,
          emailVerified: payload.email_verified,
          preferredUsername: payload.preferred_username,
          name: payload.name,
        },
      },
    };
  }
}

// The verifier for the configured external issuer, fetching its keys.
export function remoteIssuerVerifier(
  config: IssuerConfig,
  options: IssuerVerifierOptions & Omit<RemoteJwksOptions, "issuer" | "jwksUri" | "now">,
): IssuerVerifier {
  const { scopePrefix, now, ...remote } = options;
  const keys = new RemoteJwks({
    issuer: config.issuer,
    jwksUri: config.jwksUri,
    ...remote,
    ...(now ? { now } : {}),
  });
  return new IssuerVerifier(config, keys, { scopePrefix, ...(now ? { now } : {}) });
}

export const BUILTIN_CLOCK_TOLERANCE_SECONDS = 60;

// The built-in identity provider's verifier, built-in mode only: the same rules
// as an external issuer's, with its keys read in process. aud must name
// API_RESOURCE, typ must be at+jwt (it always signs that), and any client it
// registered may present a token.
export function builtinIssuerVerifier(
  config: { apiResource: string; scopePrefix: string },
  issuer: { issuer: string; algorithms: IssuerAlgorithm[]; loadKeys(): Promise<unknown[]> },
  options: { now?: () => number } = {},
): IssuerVerifier {
  return new IssuerVerifier(
    {
      issuer: issuer.issuer,
      audiences: [config.apiResource],
      clientIds: [],
      algorithms: issuer.algorithms,
      jwksUri: null,
      clockToleranceSeconds: BUILTIN_CLOCK_TOLERANCE_SECONDS,
      requireAtJwt: true,
      scopeClaim: null,
    },
    new LocalJwks(() => issuer.loadKeys(), options.now ? { now: options.now } : {}),
    { scopePrefix: config.scopePrefix, ...(options.now ? { now: options.now } : {}) },
  );
}

// What the core asks of a verifier: the issuer it trusts now, and a verdict.
export type TokenVerifier = Pick<IssuerVerifier, "issuer" | "verify">;

// The built-in issuer of every tenant (decision T18): each tenant's built-in
// identity provider is its own issuer (its base URL followed by /idp, or
// IDP_ISSUER for a tenant with none), signs with its own keys, and its tokens
// name its own API resource. One verifier per address, made on first use; each
// reads its keys inside the tenant it was asked in, so row-level security
// hands it that tenant's keys only. A token from another tenant's issuer is
// "wrong issuer".
export function tenantBuiltinVerifier(
  config: { apiResource: string; scopePrefix: string },
  issuer: { issuer: string; algorithms: IssuerAlgorithm[]; loadKeys(): Promise<unknown[]> },
  addressKey: () => string,
  options: { now?: () => number } = {},
): TokenVerifier {
  const byAddress = new Map<string, IssuerVerifier>();
  onTenantGone((t) => byAddress.delete(addressKeyOf(t)));
  const current = () => {
    const key = addressKey();
    let v = byAddress.get(key);
    if (!v) {
      // Read now, as the tenant sees them.
      v = builtinIssuerVerifier(
        { apiResource: config.apiResource, scopePrefix: config.scopePrefix },
        { issuer: issuer.issuer, algorithms: issuer.algorithms, loadKeys: () => issuer.loadKeys() },
        options,
      );
      byAddress.set(key, v);
    }
    return v;
  };
  return {
    get issuer() {
      return current().issuer;
    },
    verify: (bearer: string) => current().verify(bearer),
  };
}
