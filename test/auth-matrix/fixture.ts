// One issuer the matrix runs against. Each implementation configures exactly
// one; nothing here trusts two at once. Every URL is on loopback.
export type AccessTokenRequest = {
  subject: string;
  clientId: string;
  // Wire names, prefix included: what the issuer puts in the token.
  scopes: string[];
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
