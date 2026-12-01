import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair } from "jose";
import Provider, { errors } from "oidc-provider";
import type { AccessTokenRequest, ClientCredentialsRequest, IssuerFixture } from "./fixture.js";

const REDIRECT_URI = "http://127.0.0.1:9/callback";
// Registered clients and their secrets. Each uses client_secret_basic (§7.4).
const WEB = { id: "fleet-web", secret: "fleet-web-secret" };
const SERVICES = ["svc-reports", "svc-sync", "svc-admin"];
const serviceSecret = (id: string) => `${id}-secret`;

const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;

async function privateJwk(kid: string) {
  const { privateKey } = await generateKeyPair("RS256", { extractable: true });
  return { ...(await exportJWK(privateKey)), kid, alg: "RS256", use: "sig" };
}

// A real OpenID provider (panva oidc-provider), in process on loopback, issuing
// JWT access tokens for one resource through the code flow and client
// credentials. Its dev login and consent pages are driven over HTTP.
export class OidcProviderIssuer implements IssuerFixture {
  issuer = "";
  resource = "";
  // The ID token from the last code flow, for the ID-token-as-bearer case.
  lastIdToken = "";
  private provider!: Provider;
  private server!: Server;
  private down = false;
  private rotation = 0;
  private scopes: string[] = [];
  private accounts: Record<string, Record<string, unknown>> = {};

  // scopes: the wire names the resource server offers. accounts: claims a
  // subject's ID token and access tokens carry besides sub (none by default).
  static async start(
    resource: string,
    scopes: string[],
    accounts: Record<string, Record<string, unknown>> = {},
  ): Promise<OidcProviderIssuer> {
    const fixture = new OidcProviderIssuer();
    fixture.resource = resource;
    fixture.scopes = scopes;
    fixture.accounts = accounts;
    fixture.server = createServer((req, res) => fixture.handle(req, res));
    await new Promise<void>((resolve) => fixture.server.listen(0, "127.0.0.1", resolve));
    const { port } = fixture.server.address() as AddressInfo;
    fixture.issuer = `http://127.0.0.1:${port}`;
    fixture.provider = await fixture.build();
    return fixture;
  }

  private async build(): Promise<Provider> {
    const resource = this.resource;
    const scope = this.scopes.join(" ");
    const provider = new Provider(this.issuer, {
      clients: [
        {
          client_id: WEB.id,
          client_secret: WEB.secret,
          grant_types: ["authorization_code"],
          response_types: ["code"],
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "client_secret_basic",
        },
        ...SERVICES.map((id) => ({
          client_id: id,
          client_secret: serviceSecret(id),
          grant_types: ["client_credentials"],
          response_types: [],
          redirect_uris: [],
          token_endpoint_auth_method: "client_secret_basic" as const,
        })),
      ],
      jwks: { keys: [await privateJwk(`provider-key-${this.rotation}`)] },
      cookies: { keys: [randomBytes(16).toString("hex")] },
      findAccount: async (_ctx, sub) => ({
        accountId: sub,
        claims: async () => ({ ...this.accounts[sub], sub }),
      }),
      claims: {
        openid: ["sub"],
        profile: ["preferred_username", "name"],
        email: ["email", "email_verified"],
      },
      // A user's profile in their access tokens too, as some issuers allow.
      extraTokenClaims: (_ctx, token) =>
        "accountId" in token && typeof token.accountId === "string"
          ? this.accounts[token.accountId]
          : undefined,
      features: {
        devInteractions: { enabled: true },
        clientCredentials: { enabled: true },
        resourceIndicators: {
          enabled: true,
          defaultResource: () => undefined as unknown as string,
          useGrantedResource: () => true,
          getResourceServerInfo: (_ctx, indicator) => {
            if (indicator !== resource) throw new errors.InvalidTarget();
            return {
              scope,
              audience: resource,
              accessTokenFormat: "jwt",
              accessTokenTTL: 900,
              jwt: { sign: { alg: "RS256" } },
            };
          },
        },
      },
    });
    // Its own logging would print every refused request.
    provider.on("server_error", () => {});
    return provider;
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    const url = req.url ?? "";
    if (this.down && (url.startsWith("/.well-known/") || url.startsWith("/jwks"))) {
      res.writeHead(503).end("down");
      return;
    }
    void this.provider.callback()(req, res);
  }

  async mintAccessToken(request: AccessTokenRequest): Promise<string> {
    if (request.clientId !== WEB.id) throw new Error(`only ${WEB.id} runs the code flow here`);
    const jar = new Map<string, string>();
    const cookie = () => [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const send = async (url: string, init: RequestInit = {}) => {
      const res = await fetch(new URL(url, this.issuer), {
        ...init,
        redirect: "manual",
        headers: { ...(init.headers as Record<string, string>), cookie: cookie() },
      });
      for (const line of res.headers.getSetCookie()) {
        const [pair] = line.split(";");
        const at = pair?.indexOf("=") ?? -1;
        if (pair && at > 0) jar.set(pair.slice(0, at), pair.slice(at + 1));
      }
      return { res, text: await res.text() };
    };
    const form = (fields: Record<string, string>) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
    });

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authorize = new URL("/auth", this.issuer);
    authorize.search = new URLSearchParams({
      client_id: WEB.id,
      response_type: "code",
      redirect_uri: REDIRECT_URI,
      scope: ["openid", ...(request.openidScopes ?? []), ...request.scopes].join(" "),
      resource: this.resource,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "s",
      nonce: "n",
    }).toString();

    let location = authorize.toString();
    for (let hops = 0; hops < 12; hops++) {
      if (location.startsWith(REDIRECT_URI)) break;
      let { res, text } = await send(location);
      // A dev interaction page names its prompt in a hidden field.
      const prompt = /name="prompt" value="(login|consent)"/.exec(text)?.[1];
      if (prompt === "login") {
        ({ res } = await send(location, form({ prompt, login: request.subject, password: "x" })));
      } else if (prompt === "consent") {
        ({ res } = await send(location, form({ prompt })));
      }
      const next = res.headers.get("location");
      if (!next) throw new Error(`the code flow stopped at ${res.status}`);
      location = new URL(next, this.issuer).toString();
    }
    const code = new URL(location).searchParams.get("code");
    if (!code) throw new Error(`no code in ${location}`);
    const token = await fetch(new URL("/token", this.issuer), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic(WEB.id, WEB.secret),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
        resource: this.resource,
      }).toString(),
    });
    const body = (await token.json()) as { access_token?: string; id_token?: string };
    if (!body.access_token) throw new Error(`token endpoint: ${token.status} ${JSON.stringify(body)}`);
    this.lastIdToken = body.id_token ?? "";
    return body.access_token;
  }

  async mintClientCredentials(request: ClientCredentialsRequest): Promise<string> {
    if (!SERVICES.includes(request.clientId)) throw new Error(`unknown service ${request.clientId}`);
    const fields: Record<string, string> = {
      grant_type: "client_credentials",
      scope: request.scopes.join(" "),
    };
    const resource = request.resource === undefined ? this.resource : request.resource;
    if (resource) fields.resource = resource;
    const res = await fetch(new URL("/token", this.issuer), {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basic(request.clientId, serviceSecret(request.clientId)),
      },
      body: new URLSearchParams(fields).toString(),
    });
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new Error(`token endpoint: ${res.status} ${JSON.stringify(body)}`);
    return body.access_token;
  }

  // A new provider with a new key at the same issuer. The old key is no longer published.
  async rotateKeys(): Promise<void> {
    this.rotation++;
    this.provider = await this.build();
  }

  jwksDown(down: boolean): void {
    this.down = down;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
