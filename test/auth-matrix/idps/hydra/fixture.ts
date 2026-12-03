// Plain Ory Hydra, the engine under any Hydra-based issuer, without anyone's
// policy. The login and consent app is harness code, not a server: it reads
// each challenge from the redirect and accepts it over the admin API. That is
// where bundles live at a Hydra-based issuer: consent grants the requested
// scopes that the user's role holds, and the API's audience (Hydra checks
// neither).
//
// Facts this fixture relies on, observed for this image: RFC 8707 resource is
// ignored (only Hydra's own audience parameter sets aud, checked against the
// client's audience list); client credentials without audience give aud [];
// scope_claim both gives scope and scp; the header typ is JWT; client_id is a
// top-level claim; the registered token-endpoint auth method is enforced.
import { type StartedTestContainer, Wait } from "testcontainers";
import { EXTERNAL_RESOURCE } from "../../../helpers/external.js";
import {
  MATRIX_ROLE,
  type MatrixService,
  type MatrixUser,
  matrixEmail,
  type RealIssuer,
} from "../../fixture.js";
import { ALL_WIRE, FOREIGN, OPENID, serviceWire, wireBundle } from "../bundles.js";
import {
  Browser,
  basicAuth,
  ensureImage,
  freePort,
  LoopbackContainer,
  loopback,
  pkce,
  tokenRequest,
} from "../harness.js";
import { IMAGES } from "../images.js";

export const OTHER_AUDIENCE = "https://other-api.example";
const REDIRECT_URI = "http://127.0.0.1:9/callback";
const WEB = "fleet-web";
const secretOf = (client: MatrixService) => `${client}-secret-for-the-matrix`;

// The token-endpoint auth method each client is registered with, and the one
// the harness sends (plan §7.4: Hydra enforces it strictly).
export const AUTH_METHOD: Record<typeof WEB | MatrixService, string> = {
  [WEB]: "none",
  "svc-reports": "client_secret_basic",
  "svc-admin": "client_secret_post",
};

// The clients, as POST /admin/clients bodies.
export function hydraClients(): Array<Record<string, unknown>> {
  return [
    {
      client_id: WEB,
      client_name: "Fleet web (public, PKCE)",
      token_endpoint_auth_method: AUTH_METHOD[WEB],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      redirect_uris: [REDIRECT_URI],
      scope: [...OPENID, ...ALL_WIRE, ...FOREIGN].join(" "),
      audience: [EXTERNAL_RESOURCE, OTHER_AUDIENCE],
    },
    ...(["svc-reports", "svc-admin"] as const).map((client) => ({
      client_id: client,
      client_secret: secretOf(client),
      token_endpoint_auth_method: AUTH_METHOD[client],
      grant_types: ["client_credentials"],
      response_types: [],
      scope: serviceWire(client).join(" "),
      audience: [EXTERNAL_RESOURCE],
    })),
  ];
}

// What the consent app grants: the requested scopes that are OpenID scopes,
// in the user's bundle, or another API's (which the server must ignore).
export function grantedScopes(user: MatrixUser, requested: string[]): string[] {
  const allowed = new Set([...OPENID, ...wireBundle(MATRIX_ROLE[user]), ...FOREIGN]);
  return requested.filter((scope) => allowed.has(scope));
}

class Hydra implements RealIssuer {
  name = "hydra";
  issuer = "";
  env: Record<string, string> = {};
  private admin = "";

  constructor(private container: StartedTestContainer) {}

  async init(publicPort: number) {
    const host = loopback(this.container);
    this.admin = `http://${host}:${this.container.getMappedPort(4445)}`;
    const discovery = (await (
      await fetch(`http://${host}:${publicPort}/.well-known/openid-configuration`)
    ).json()) as { issuer: string };
    this.issuer = discovery.issuer;
    for (const body of hydraClients()) {
      const res = await fetch(`${this.admin}/admin/clients`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status !== 201)
        throw new Error(`hydra: client ${body.client_id}: ${res.status} ${await res.text()}`);
    }
  }

  private async accept(kind: "login" | "consent", challenge: string, body: unknown): Promise<string> {
    const res = await fetch(
      `${this.admin}/admin/oauth2/auth/requests/${kind}/accept?${kind}_challenge=${encodeURIComponent(challenge)}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    );
    const answer = (await res.json()) as { redirect_to?: string };
    if (!answer.redirect_to)
      throw new Error(`hydra: ${kind} accept: ${res.status} ${JSON.stringify(answer)}`);
    return answer.redirect_to;
  }

  private async codeFlow(user: MatrixUser, wireScopes: string[], audience: string) {
    const browser = new Browser();
    const { verifier, challenge } = pkce();
    const authorize = new URL(`${this.issuer.replace(/\/$/, "")}/oauth2/auth`);
    authorize.search = new URLSearchParams({
      client_id: WEB,
      response_type: "code",
      redirect_uri: REDIRECT_URI,
      scope: [...OPENID, ...wireScopes].join(" "),
      state: "state-for-the-matrix",
      nonce: "nonce-for-the-matrix",
      code_challenge: challenge,
      code_challenge_method: "S256",
      audience,
      // Ignored by Hydra; sent because clients always send it.
      resource: EXTERNAL_RESOURCE,
    }).toString();

    let location = (await browser.go(authorize.toString())).location;
    for (let hops = 0; hops < 10 && location && !location.startsWith(REDIRECT_URI); hops++) {
      const url = new URL(location);
      const login = url.searchParams.get("login_challenge");
      const consent = url.searchParams.get("consent_challenge");
      if (login) {
        location = await this.accept("login", login, { subject: user });
      } else if (consent) {
        const request = (await (
          await fetch(`${this.admin}/admin/oauth2/auth/requests/consent?consent_challenge=${consent}`)
        ).json()) as { requested_scope: string[]; requested_access_token_audience: string[] };
        location = await this.accept("consent", consent, {
          grant_scope: grantedScopes(user, request.requested_scope),
          grant_access_token_audience: request.requested_access_token_audience,
          session: {
            id_token: {
              preferred_username: user,
              email: matrixEmail(user),
              email_verified: user !== "unverified",
            },
          },
        });
      }
      location = (await browser.go(location as string)).location;
    }
    const code = location ? new URL(location).searchParams.get("code") : null;
    if (!code) throw new Error(`hydra: the code flow ended at ${location}`);
    const body = await tokenRequest(`${this.issuer.replace(/\/$/, "")}/oauth2/token`, {
      grant_type: "authorization_code",
      client_id: WEB,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      resource: EXTERNAL_RESOURCE,
    });
    return { access: body.access_token as string, id: (body.id_token as string | undefined) ?? null };
  }

  userToken(user: MatrixUser, wireScopes: string[]) {
    return this.codeFlow(user, wireScopes, EXTERNAL_RESOURCE);
  }

  async otherAudienceToken() {
    return (await this.codeFlow("owner", wireBundle("owner"), OTHER_AUDIENCE)).access;
  }

  async serviceToken(client: MatrixService, options: { audience?: boolean } = {}) {
    const fields: Record<string, string> = {
      grant_type: "client_credentials",
      scope: serviceWire(client).join(" "),
      resource: EXTERNAL_RESOURCE,
    };
    if (options.audience !== false) fields.audience = EXTERNAL_RESOURCE;
    const headers: Record<string, string> = {};
    if (AUTH_METHOD[client] === "client_secret_basic")
      headers.authorization = basicAuth(client, secretOf(client));
    else Object.assign(fields, { client_id: client, client_secret: secretOf(client) });
    const body = await tokenRequest(`${this.issuer.replace(/\/$/, "")}/oauth2/token`, fields, headers);
    return body.access_token as string;
  }

  async stop() {
    await this.container.stop();
  }
}

export async function startHydra(): Promise<RealIssuer> {
  await ensureImage(IMAGES.hydra);
  // The issuer is configured before start, so its port is fixed.
  const port = await freePort();
  const container = await new LoopbackContainer(IMAGES.hydra)
    .withCommand(["serve", "all", "--dev"])
    .withEnvironment({
      DSN: "memory",
      URLS_SELF_ISSUER: `http://127.0.0.1:${port}`,
      URLS_LOGIN: "http://127.0.0.1:9/login",
      URLS_CONSENT: "http://127.0.0.1:9/consent",
      STRATEGIES_ACCESS_TOKEN: "jwt",
      STRATEGIES_SCOPE: "exact",
      STRATEGIES_JWT_SCOPE_CLAIM: "both",
      OAUTH2_PKCE_ENFORCED: "true",
      SECRETS_SYSTEM: "a-system-secret-for-the-auth-matrix-only",
      LOG_LEVEL: "warn",
    })
    .withLoopbackPorts({ container: 4444, host: port }, 4445)
    .withWaitStrategy(Wait.forHttp("/health/ready", 4445))
    .withStartupTimeout(120_000)
    .start();
  const hydra = new Hydra(container);
  try {
    await hydra.init(port);
  } catch (err) {
    await container.stop();
    throw err;
  }
  return hydra;
}
