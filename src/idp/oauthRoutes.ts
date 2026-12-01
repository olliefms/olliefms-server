import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Config, IdpConfig } from "../config.js";
import { declareRoute, type PrincipalEnv } from "../core/auth/public.js";
import type { Db } from "../db/client.js";
import type { AuthServer } from "./authServer.js";
import { publishedKeys } from "./keys.js";

// The authorization server's routes, the only way into it. Each is mounted by
// its exact path, so every other endpoint of the plugins answers the app's 404
// and never reaches better-auth.
//
// Open now: discovery (both forms) and the key set. The authorize, consent,
// token, userinfo, revocation and end-session endpoints stay unmounted until
// every code and token they issue is limited to what the signed-in user and the
// client are allowed (the scope rules of the authorization server), and the
// sign-in and consent pages exist.

export const DISCOVERY_PATH = "/idp/.well-known/openid-configuration";
// RFC 8414 §3: the well-known name inserted before the issuer's path.
export const RFC8414_DISCOVERY_PATH = "/.well-known/oauth-authorization-server/idp";
export const JWKS_PATH = "/idp/jwks";

// The paths a browser client on a listed origin may read across origins.
export const IDP_CORS_PATHS = ["/idp/.well-known/*", JWKS_PATH] as const;

// What the discovery document may say. Everything else the plugin advertises
// is something this server refuses or does not offer: introspection,
// private_key_jwt, the claims parameter, back-channel logout, DPoP, dynamic
// registration, prompt=create and select_account.
const AUTH_METHODS = ["client_secret_basic", "client_secret_post", "none"];
const KEPT = [
  "issuer",
  "authorization_endpoint",
  "token_endpoint",
  "userinfo_endpoint",
  "jwks_uri",
  "revocation_endpoint",
  "end_session_endpoint",
  "scopes_supported",
  "claims_supported",
  "response_types_supported",
  "response_modes_supported",
  "grant_types_supported",
  "subject_types_supported",
  "code_challenge_methods_supported",
  "authorization_response_iss_parameter_supported",
] as const;

export function filterDiscovery(doc: Record<string, unknown>, idp: IdpConfig): Record<string, unknown> {
  const kept: Record<string, unknown> = {};
  for (const name of KEPT) if (doc[name] !== undefined) kept[name] = doc[name];
  return {
    ...kept,
    // Exactly the configured issuer, which is what iss carries.
    issuer: idp.issuer,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    code_challenge_methods_supported: ["S256"],
    subject_types_supported: ["public"],
    token_endpoint_auth_methods_supported: AUTH_METHODS,
    revocation_endpoint_auth_methods_supported: AUTH_METHODS,
    id_token_signing_alg_values_supported: [idp.signingAlg],
    prompt_values_supported: ["none", "login", "consent"],
    claims_parameter_supported: false,
    request_parameter_supported: false,
    request_uri_parameter_supported: false,
  };
}

const DISCOVERY_CACHE = "public, max-age=300";
// Short: after a rotation, a client that cached the set sees the new key soon.
const JWKS_CACHE = "public, max-age=60";

export function mountAuthorizationServer(
  app: OpenAPIHono<PrincipalEnv>,
  deps: { db: Db; config: Config; authServer: AuthServer },
) {
  const idp = deps.config.idp;
  if (!idp) throw new Error("the authorization server needs built-in mode");
  // Built once, on first use: the plugin's document depends on nothing that changes.
  let discovery: Promise<Record<string, unknown>> | null = null;
  const document = () => {
    discovery ??= deps.authServer.api
      .getOpenIdConfig()
      .then((doc) => filterDiscovery(doc as unknown as Record<string, unknown>, idp))
      .catch((err: unknown) => {
        discovery = null;
        throw err;
      });
    return discovery;
  };
  const serveDiscovery = async (c: {
    json: (body: unknown, status: 200, headers: Record<string, string>) => Response;
  }) => c.json(await document(), 200, { "cache-control": DISCOVERY_CACHE });

  for (const path of [DISCOVERY_PATH, RFC8414_DISCOVERY_PATH, JWKS_PATH]) {
    declareRoute("GET", path, "open", { kind: "public" });
  }
  app.get(DISCOVERY_PATH, (c) => serveDiscovery(c));
  app.get(RFC8414_DISCOVERY_PATH, (c) => serveDiscovery(c));
  app.get(JWKS_PATH, async (c) =>
    c.json({ keys: await publishedKeys(deps.db, idp) }, 200, { "cache-control": JWKS_CACHE }),
  );
}
