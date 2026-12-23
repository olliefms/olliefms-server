// The asymmetric JWS algorithms an issuer may be trusted with. none and every
// HMAC algorithm are absent: a token signed with a shared secret could be
// forged by anyone who holds the issuer's public key as that secret.
export const ISSUER_ALGORITHMS = [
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
  // Post-quantum. Needs Node 24.7, which the container image has.
  "ML-DSA-44",
  "ML-DSA-65",
  "ML-DSA-87",
] as const;
export type IssuerAlgorithm = (typeof ISSUER_ALGORITHMS)[number];

// The one external issuer this server trusts (OIDC_* settings).
export type IssuerConfig = {
  // Compared with iss exactly, as configured.
  issuer: string;
  // aud must contain at least one.
  audiences: string[];
  // Empty: any client.
  clientIds: string[];
  algorithms: IssuerAlgorithm[];
  // Null: from discovery.
  jwksUri: string | null;
  clockToleranceSeconds: number;
  requireAtJwt: boolean;
  // An extra claim to read scopes from, besides scope and scp.
  scopeClaim: string | null;
};

const LOOPBACK_V4 = /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const isLoopback = (hostname: string) =>
  hostname === "localhost" || hostname === "[::1]" || LOOPBACK_V4.test(hostname);

// URL parsing drops or encodes these, so the string used would not be the one given.
const SPACE_OR_CONTROL = /[\s\p{Cc}]/u;

// Why a URL may not name an issuer, its discovery document or its keys, or null
// when it may: https, or http on a loopback host, with no credentials, query or
// fragment. The string is not normalised, because an issuer is compared exactly,
// so it must already be written plainly.
export function issuerUrlProblem(value: string): string | null {
  if (SPACE_OR_CONTROL.test(value)) return "must not contain whitespace or control characters";
  if (!value.startsWith("https://") && !value.startsWith("http://")) {
    return "must start with https:// or http://";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be an absolute URL";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url.hostname))) {
    return "must use https, or http on a loopback host";
  }
  if (url.username || url.password) return "must not carry credentials";
  if (value.includes("?") || value.includes("#")) return "must have no query or fragment";
  return null;
}

// The same for the URL of an issuer's keys, which may not be weaker than the
// issuer's own: only a loopback http issuer may name loopback http keys.
export function jwksUrlProblem(value: string, issuer: string): string | null {
  const problem = issuerUrlProblem(value);
  if (problem) return problem;
  if (issuer.startsWith("https://") && !value.startsWith("https://")) {
    return "must use https when the issuer does";
  }
  return null;
}
