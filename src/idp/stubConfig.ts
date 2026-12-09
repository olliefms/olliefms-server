import { type Config, DEFAULT_IDP_ACCESS_TOKEN_TTL_SECONDS } from "../config.js";

// The settings a built-in server describes itself with when nothing is behind
// it: the committed openapi.json (scripts/emit-openapi.ts) and the tests' stub
// router. Not read from the environment, so the committed document is the same
// wherever it is emitted. Its origin is an example, as in the README.
export const STUB_ORIGIN = "https://fleet.example.com";

export function stubBuiltinConfig(scopePrefix: string): Config {
  return {
    scopePrefix,
    publicBaseUrl: STUB_ORIGIN,
    apiResource: STUB_ORIGIN,
    corsOrigins: [],
    oidc: null,
    provisioning: null,
    idp: {
      issuer: `${STUB_ORIGIN}/idp`,
      signingAlg: "RS256",
      accessTokenTtlSeconds: DEFAULT_IDP_ACCESS_TOKEN_TTL_SECONDS,
      clientsFile: null,
      instanceName: "olliefms",
      logoFile: null,
      bootstrapOwner: null,
      dcr: null,
    },
    trustedProxies: [],
    rateLimit: "off",
    documents: {
      store: "fs",
      path: "./data/documents",
      s3: null,
      maxBytes: 25 * 1024 * 1024,
      linkTtlSeconds: 300,
      accessLogRetentionDays: 365,
    },
  } as Partial<Config> as Config;
}
