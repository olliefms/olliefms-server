// Keycloak in dev mode with a generated realm import. Tokens come from a real
// code flow (the login form is driven over HTTP) and from client credentials.
// Keycloak does not implement RFC 8707: aud comes from an audience mapper on a
// default client scope. The harness still sends resource.
import { type StartedTestContainer, Wait } from "testcontainers";
import { EXTERNAL_RESOURCE } from "../../../helpers/external.js";
import type { MatrixService, MatrixUser, RealIssuer } from "../../fixture.js";
import { OPENID, serviceWire, wireBundle } from "../bundles.js";
import {
  Browser,
  basicAuth,
  ensureImage,
  LoopbackContainer,
  loopback,
  pkce,
  tokenRequest,
} from "../harness.js";
import { IMAGES } from "../images.js";
import {
  AUTH_METHOD,
  keycloakRealm,
  OTHER_WEB,
  passwordOf,
  REALM,
  REDIRECT_URI,
  secretOf,
  WEB,
} from "./realm.js";

const decodeEntities = (text: string) =>
  text
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    // Last, so "&amp;lt;" is read once, as "&lt;".
    .replace(/&amp;/g, "&");

class Keycloak implements RealIssuer {
  name = "keycloak";
  issuer = "";
  env: Record<string, string> = {};
  private tokenEndpoint = "";
  private authorizationEndpoint = "";

  constructor(private container: StartedTestContainer) {}

  async init() {
    const host = loopback(this.container);
    const base = `http://${host}:${this.container.getMappedPort(8080)}/realms/${REALM}`;
    const discovery = (await (await fetch(`${base}/.well-known/openid-configuration`)).json()) as {
      issuer: string;
      token_endpoint: string;
      authorization_endpoint: string;
    };
    this.issuer = discovery.issuer;
    this.tokenEndpoint = discovery.token_endpoint;
    this.authorizationEndpoint = discovery.authorization_endpoint;
  }

  private async codeFlow(user: MatrixUser, wireScopes: string[], clientId: string) {
    const browser = new Browser();
    const { verifier, challenge } = pkce();
    const authorize = new URL(this.authorizationEndpoint);
    authorize.search = new URLSearchParams({
      client_id: clientId,
      response_type: "code",
      redirect_uri: REDIRECT_URI,
      scope: [...OPENID, ...wireScopes].join(" "),
      state: "state-for-the-matrix",
      nonce: "nonce-for-the-matrix",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: EXTERNAL_RESOURCE,
    }).toString();
    const page = await browser.go(authorize.toString());
    const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(page.text)?.[1];
    if (!action) throw new Error(`keycloak: no login form (${page.res.status}): ${page.text.slice(0, 300)}`);
    const login = await browser.postForm(decodeEntities(action), {
      username: user,
      password: passwordOf(user),
      credentialId: "",
    });
    const code = login.location?.startsWith(REDIRECT_URI)
      ? new URL(login.location).searchParams.get("code")
      : null;
    if (!code) {
      throw new Error(
        `keycloak: login ended at ${login.res.status} ${login.location}: ${login.text.slice(0, 300)}`,
      );
    }
    const body = await tokenRequest(this.tokenEndpoint, {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier,
      resource: EXTERNAL_RESOURCE,
    });
    return { access: body.access_token as string, id: (body.id_token as string | undefined) ?? null };
  }

  userToken(user: MatrixUser, wireScopes: string[]) {
    return this.codeFlow(user, wireScopes, WEB);
  }

  async otherAudienceToken() {
    return (await this.codeFlow("owner", wireBundle("owner"), OTHER_WEB)).access;
  }

  async serviceToken(client: MatrixService) {
    const fields: Record<string, string> = {
      grant_type: "client_credentials",
      scope: serviceWire(client).join(" "),
      resource: EXTERNAL_RESOURCE,
    };
    const headers: Record<string, string> = {};
    if (AUTH_METHOD[client] === "client_secret_basic")
      headers.authorization = basicAuth(client, secretOf(client));
    else Object.assign(fields, { client_id: client, client_secret: secretOf(client) });
    return (await tokenRequest(this.tokenEndpoint, fields, headers)).access_token as string;
  }

  async stop() {
    await this.container.stop();
  }
}

export async function startKeycloak(): Promise<RealIssuer> {
  await ensureImage(IMAGES.keycloak);
  const container = await new LoopbackContainer(IMAGES.keycloak)
    .withCommand(["start-dev", "--import-realm"])
    .withEnvironment({ KC_LOG_LEVEL: "warn" })
    .withCopyContentToContainer([
      { content: JSON.stringify(keycloakRealm()), target: `/opt/keycloak/data/import/${REALM}.json` },
    ])
    .withLoopbackPorts(8080)
    .withWaitStrategy(Wait.forHttp(`/realms/${REALM}/.well-known/openid-configuration`, 8080))
    .withStartupTimeout(240_000)
    .start();
  const keycloak = new Keycloak(container);
  try {
    await keycloak.init();
  } catch (err) {
    await container.stop();
    throw err;
  }
  return keycloak;
}
