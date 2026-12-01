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

// Why a URL may not name an issuer, its discovery document or its keys, or null
// when it may: https, or http on a loopback host, with no credentials, query or
// fragment. The string is not normalised, because an issuer is compared exactly.
export function issuerUrlProblem(value: string): string | null {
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
