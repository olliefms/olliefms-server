import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { decodeJwt, exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import type { AccessTokenRequest, ClientCredentialsRequest, IssuerFixture } from "./fixture.js";

// How the key set or discovery endpoint answers.
export type Behaviour =
  | "ok"
  | "down"
  // To a path that answers with the document that was asked for.
  | "redirect"
  // 203 with a good document.
  | "non-authoritative"
  | "oversize"
  | "slow"
  | "non-json"
  | "too-many-keys"
  | "no-usable-keys"
  | "wrong-issuer"
  | "http-jwks-uri";

// How the userinfo endpoint answers. Behaviour values apply as for the other
// documents; these are its own.
export type UserinfoBehaviour =
  | Behaviour
  | "unauthorized"
  | "forbidden"
  | "bad-request"
  | "not-found"
  | "server-error"
  | "sub-mismatch"
  | "jwt-content-type"
  | "array";

type SigningKey = { kid: string; alg: string; privateKey: CryptoKey; publicJwk: JWK };

export async function signingKey(
  alg: "RS256" | "ES256" | "PS256" | "EdDSA" | "ML-DSA-65",
  kid: string,
): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: true });
  const publicJwk = { ...(await exportJWK(publicKey)), kid, alg, use: "sig" };
  return { kid, alg, privateKey, publicJwk };
}

const REDIRECTED = "/redirected";

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export type SignOptions = {
  claims?: Record<string, unknown>;
  // Header members to add or override. alg and kid default to the key's.
  header?: Record<string, unknown>;
  // Claims to leave out of the defaults.
  omit?: string[];
  key?: SigningKey;
};

// A controllable issuer for the cases a real provider will not produce: hand
// signed tokens, outages, redirects, oversized or slow documents.
export class LocalIssuer implements IssuerFixture {
  issuer = "";
  resource = "";
  jwksUri = "";
  discovery: Behaviour = "ok";
  jwks: Behaviour = "ok";
  // Extra entries published as they are, after the signing keys.
  extraKeys: unknown[] = [];
  fetches = { discovery: 0, jwks: 0, userinfo: 0, redirectedUserinfo: 0 };
  userinfo: UserinfoBehaviour = "ok";
  // The userinfo_endpoint discovery names. Null: none. Default: this server's.
  userinfoEndpoint: string | null | undefined = undefined;
  // What userinfo answers for each sub, besides sub itself.
  userinfoClaims = new Map<string, Record<string, unknown>>();
  // Access tokens userinfo answers with 401, whatever the behaviour.
  userinfoRefusedTokens = new Set<string>();
  // Milliseconds userinfo waits before it answers.
  userinfoDelayMs = 0;
  // The Authorization header of each userinfo request, in order.
  userinfoAuthorizations: string[] = [];
  // Milliseconds since the epoch used for iat and exp. Tests move it with the verifier's clock.
  now = Date.now();
  current!: SigningKey;
  private published: SigningKey[] = [];
  private server!: Server;
  private rotation = 0;
  private pendingSlow = new Set<ServerResponse>();

  static async start(resource: string): Promise<LocalIssuer> {
    const issuer = new LocalIssuer();
    issuer.resource = resource;
    issuer.current = await signingKey("RS256", "key-0");
    issuer.published = [issuer.current];
    issuer.server = createServer((req, res) => issuer.handle(req, res));
    await new Promise<void>((resolve) => issuer.server.listen(0, "127.0.0.1", resolve));
    const { port } = issuer.server.address() as AddressInfo;
    issuer.issuer = `http://127.0.0.1:${port}`;
    issuer.jwksUri = `${issuer.issuer}/jwks`;
    return issuer;
  }

  // Signing keys stay private to this fixture; the set publishes their public halves.
  publish(...keys: SigningKey[]) {
    this.published.push(...keys);
  }

  private answer(res: ServerResponse, behaviour: Behaviour, body: unknown, path: string) {
    switch (behaviour) {
      case "down":
        res.writeHead(503).end("down");
        return;
      case "redirect":
        res.writeHead(302, { location: `${this.issuer}${REDIRECTED}${path}` }).end();
        return;
      case "non-authoritative":
        res.writeHead(203, { "content-type": "application/json" }).end(JSON.stringify(body));
        return;
      case "oversize":
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ...(body as object), padding: "x".repeat(300 * 1024) }));
        return;
      case "slow":
        // Never answers; the verifier's timeout ends the request.
        this.pendingSlow.add(res);
        res.on("close", () => this.pendingSlow.delete(res));
        return;
      case "non-json":
        res.writeHead(200, { "content-type": "text/html" }).end("<html>sign in</html>");
        return;
      default:
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    const url = req.url ?? "";
    const redirected = url.startsWith(`${REDIRECTED}/`);
    const path = redirected ? url.slice(REDIRECTED.length) : url;
    if (path === "/.well-known/openid-configuration") {
      this.fetches.discovery++;
      const userinfoEndpoint =
        this.userinfoEndpoint === undefined ? `${this.issuer}/userinfo` : this.userinfoEndpoint;
      const doc = {
        issuer: this.discovery === "wrong-issuer" ? `${this.issuer}/` : this.issuer,
        jwks_uri: this.discovery === "http-jwks-uri" ? "http://keys.example.com/jwks" : this.jwksUri,
        ...(userinfoEndpoint === null ? {} : { userinfo_endpoint: userinfoEndpoint }),
      };
      this.answer(res, redirected ? "ok" : this.discovery, doc, path);
      return;
    }
    if (path === "/jwks") {
      this.fetches.jwks++;
      let keys: unknown[] = [...this.published.map((k) => k.publicJwk), ...this.extraKeys];
      if (this.jwks === "too-many-keys") keys = Array.from({ length: 101 }, () => this.current.publicJwk);
      if (this.jwks === "no-usable-keys") keys = [{ kty: "oct", kid: "s", k: "c2VjcmV0" }];
      this.answer(res, redirected ? "ok" : this.jwks, { keys }, path);
      return;
    }
    if (path === "/userinfo") {
      if (redirected) this.fetches.redirectedUserinfo++;
      else this.fetches.userinfo++;
      this.userinfoAuthorizations.push(req.headers.authorization ?? "");
      setTimeout(() => this.answerUserinfo(req, res, redirected), this.userinfoDelayMs);
      return;
    }
    res.writeHead(404).end();
  }

  private answerUserinfo(req: IncomingMessage, res: ServerResponse, redirected: boolean) {
    const header = req.headers.authorization ?? "";
    let sub = "";
    try {
      sub = String(decodeJwt(header.replace(/^Bearer /, "")).sub ?? "");
    } catch {
      res.writeHead(401).end();
      return;
    }
    const body = { sub, ...this.userinfoClaims.get(sub) };
    const refused = this.userinfoRefusedTokens.has(header.replace(/^Bearer /, ""));
    const behaviour = redirected ? "ok" : refused ? "unauthorized" : this.userinfo;
    switch (behaviour) {
      case "unauthorized":
        res.writeHead(401, { "www-authenticate": 'Bearer error="invalid_token"' }).end();
        return;
      case "forbidden":
        res.writeHead(403, { "www-authenticate": 'Bearer error="insufficient_scope"' }).end();
        return;
      case "bad-request":
        res.writeHead(400).end();
        return;
      case "not-found":
        res.writeHead(404).end();
        return;
      case "server-error":
        res.writeHead(500).end("error");
        return;
      case "sub-mismatch":
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ ...body, sub: "other" }));
        return;
      case "jwt-content-type":
        res.writeHead(200, { "content-type": "application/jwt" }).end(JSON.stringify(body));
        return;
      case "array":
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify([body]));
        return;
      case "oversize":
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ...body, padding: "x".repeat(17 * 1024) }));
        return;
      default:
        this.answer(res, behaviour, body, "/userinfo");
    }
  }

  // The claims an access token for the API carries, signed with the current key.
  async sign(options: SignOptions = {}): Promise<string> {
    const key = options.key ?? this.current;
    const iat = Math.floor(this.now / 1000);
    const defaults: Record<string, unknown> = {
      iss: this.issuer,
      sub: "user-1",
      aud: [this.resource],
      client_id: "fleet-web",
      scope: "olliefms:events:read",
      iat,
      nbf: iat,
      exp: iat + 900,
      jti: `jti-${iat}-${Math.random()}`,
    };
    for (const name of options.omit ?? []) delete defaults[name];
    const claims = { ...defaults, ...options.claims };
    return new SignJWT(claims)
      .setProtectedHeader({ alg: key.alg, kid: key.kid, typ: "at+jwt", ...options.header } as never)
      .sign(key.privateKey);
  }

  // A token whose signature part is the one given, over any header and claims.
  unsigned(header: Record<string, unknown>, claims: Record<string, unknown>, signature = ""): string {
    return `${b64(header)}.${b64(claims)}.${signature}`;
  }

  async mintAccessToken(request: AccessTokenRequest): Promise<string> {
    return this.sign({
      claims: { sub: request.subject, client_id: request.clientId, scope: request.scopes.join(" ") },
    });
  }

  async mintClientCredentials(request: ClientCredentialsRequest): Promise<string> {
    const aud = request.resource === undefined ? [this.resource] : request.resource ? [request.resource] : [];
    return this.sign({
      claims: { sub: request.clientId, client_id: request.clientId, scope: request.scopes.join(" "), aud },
    });
  }

  async rotateKeys(): Promise<void> {
    this.rotation++;
    this.current = await signingKey("RS256", `key-${this.rotation}`);
    this.published = [this.current];
  }

  jwksDown(down: boolean): void {
    this.discovery = down ? "down" : "ok";
    this.jwks = down ? "down" : "ok";
  }

  async stop(): Promise<void> {
    for (const res of this.pendingSlow) res.destroy();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}
