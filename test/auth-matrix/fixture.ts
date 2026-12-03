// One issuer the matrix runs against. Each implementation configures exactly
// one; nothing here trusts two at once. Every URL is on loopback.
export type AccessTokenRequest = {
  subject: string;
  clientId: string;
  // Wire names, prefix included: what the issuer puts in the token.
  scopes: string[];
  // OpenID scopes besides openid, such as profile and email.
  openidScopes?: string[];
};

export type ClientCredentialsRequest = {
  clientId: string;
  scopes: string[];
  // Omitted: no resource indicator is sent, as a careless client would.
  resource?: string | null;
};

export interface IssuerFixture {
  // The exact iss value, and what OIDC_ISSUER is set to.
  readonly issuer: string;
  // The audience the issuer puts in access tokens for the API.
  readonly resource: string;
  // A user's access token, as a code flow would yield it.
  mintAccessToken(request: AccessTokenRequest): Promise<string>;
  // A service account's access token: sub is the client id.
  mintClientCredentials(request: ClientCredentialsRequest): Promise<string>;
  // Signs with a new key from now on. The old key leaves the published set.
  rotateKeys(): Promise<void>;
  // While down, discovery and the key set answer 503.
  jwksDown(down: boolean): void;
  stop(): Promise<void>;
}

// The people every real issuer's fixture registers. Each has one role at the
// issuer, which decides the bundle it grants (newcomer, verified and
// unverified are dispatchers there). verified's address is verified at the
// issuer; unverified's is not.
export const MATRIX_USERS = ["owner", "dispatcher", "driver", "newcomer", "verified", "unverified"] as const;
export type MatrixUser = (typeof MATRIX_USERS)[number];
export const MATRIX_ROLE: Record<MatrixUser, "owner" | "dispatcher" | "driver"> = {
  owner: "owner",
  dispatcher: "dispatcher",
  driver: "driver",
  newcomer: "dispatcher",
  verified: "dispatcher",
  unverified: "dispatcher",
};
// preferred_username at the issuer is the key; the address is <key>@matrix.test.
export const matrixEmail = (user: MatrixUser) => `${user}@matrix.test`;

// The confidential clients every fixture registers, each with its own scope
// list (short names), as an integration's client would be.
export const MATRIX_SERVICES = ["svc-reports", "svc-admin"] as const;
export type MatrixService = (typeof MATRIX_SERVICES)[number];

// What an issuer can do, decided by how it works and not by its name. The
// shared suite skips a case by capability.
export type IssuerCaps = {
  // It drops a requested scope the user's role does not hold.
  bundles: boolean;
  // A client-credentials token's sub is the client id (labelled service).
  serviceSubIsClientId: boolean;
  // It can issue a bare and another API's scope, to show both are ignored.
  foreignScopes: boolean;
  // It can mint a token whose aud is another API.
  otherAudience: boolean;
  // It can mint a client-credentials token without the API's audience.
  serviceWithoutAudience: boolean;
  // Its userinfo endpoint answers a user's API access token.
  userinfo: boolean;
  // aud is a client id, so OIDC_AUDIENCE names it (and the default refuses it).
  audienceIsClientId: boolean;
};

// A real issuer, out of the test's control: its tokens come from its own
// endpoints, through the flows a client would use. Unlike IssuerFixture it
// cannot rotate keys or go down on demand.
export interface RealIssuer {
  readonly name: string;
  // Discovery's issuer, verbatim: OIDC_ISSUER.
  readonly issuer: string;
  // OIDC_* settings this issuer needs besides OIDC_ISSUER.
  readonly env: Record<string, string>;
  // A user's tokens, asking for openid profile email and these wire scopes.
  userToken(user: MatrixUser, wireScopes: string[]): Promise<{ access: string; id: string | null }>;
  // A client-credentials token. audience false: without the API's audience.
  serviceToken(client: MatrixService, options?: { audience?: boolean }): Promise<string>;
  // A user's access token whose aud is another API (caps.otherAudience).
  otherAudienceToken?(): Promise<string>;
  stop(): Promise<void>;
}
