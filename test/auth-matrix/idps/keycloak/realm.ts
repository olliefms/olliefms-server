// The Keycloak realm the matrix imports, rendered from the catalog and the
// bundles at test time. Bundles are role scope mappings on client scopes:
// Keycloak applies a client scope that has role scope mappings only for a user
// holding one of those roles, so a driver asking for events:read does not get
// it. Role claim path: realm roles are also in the token as "roles", which
// the server must ignore.
import type { Scope } from "../../../../src/core/auth/scopes.js";
import { EXTERNAL_RESOURCE } from "../../../helpers/external.js";
import {
  MATRIX_ROLE,
  MATRIX_SERVICES,
  MATRIX_USERS,
  type MatrixService,
  matrixEmail,
} from "../../fixture.js";
import { FOREIGN, OFFERED, ROLES, rolesHolding, SERVICE_SCOPES, wire } from "../bundles.js";

export const REALM = "olliefms";
export const OTHER_AUDIENCE = "https://other-api.example";
export const REDIRECT_URI = "http://127.0.0.1:9/callback";
export const WEB = "fleet-web";
// A client like fleet-web whose tokens are for another API.
export const OTHER_WEB = "other-web";
// Held by nobody: the role a scope no bundle holds is mapped to, so that no
// one is granted it (a client scope with no role mapping applies to anyone).
const NOBODY = "nobody";

export const passwordOf = (user: string) => `matrix-password-${user}`;
export const secretOf = (client: MatrixService) => `${client}-secret-for-the-matrix`;
// Fixed ids, so every user's sub is known before the first token.
export const userId = (index: number) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;

// The token-endpoint auth method each client is registered with, sent by the harness.
export const AUTH_METHOD: Record<typeof WEB | typeof OTHER_WEB | MatrixService, string> = {
  [WEB]: "none",
  [OTHER_WEB]: "none",
  "svc-reports": "client_secret_basic",
  "svc-admin": "client_secret_post",
};

// The roles whose holders a scope's client scope applies to.
export function scopeRoles(scope: Scope): string[] {
  const services = MATRIX_SERVICES.filter((client) => SERVICE_SCOPES[client].includes(scope));
  const roles = [...rolesHolding(scope), ...services];
  return roles.length ? roles : [NOBODY];
}

const mapper = (name: string, protocolMapper: string, config: Record<string, string>) => ({
  name,
  protocol: "openid-connect",
  protocolMapper,
  config: {
    "access.token.claim": "true",
    "id.token.claim": "true",
    "userinfo.token.claim": "true",
    "introspection.token.claim": "true",
    ...config,
  },
});

const property = (name: string, attribute: string, claim: string, type = "String") =>
  mapper(name, "oidc-usermodel-property-mapper", {
    "user.attribute": attribute,
    "claim.name": claim,
    "jsonType.label": type,
  });

const audience = (name: string, value: string) => ({
  name,
  protocol: "openid-connect",
  attributes: { "include.in.token.scope": "false", "display.on.consent.screen": "false" },
  protocolMappers: [
    {
      name: `${name} mapper`,
      protocol: "openid-connect",
      protocolMapper: "oidc-audience-mapper",
      config: {
        "included.custom.audience": value,
        "access.token.claim": "true",
        "id.token.claim": "false",
        "introspection.token.claim": "true",
      },
    },
  ],
});

const apiScope = (name: string) => ({
  name,
  protocol: "openid-connect",
  attributes: { "include.in.token.scope": "true", "display.on.consent.screen": "false" },
});

// The standard scopes, written out: a realm import that lists client scopes
// gets no built-in ones, and sub itself comes from "basic".
const STANDARD_SCOPES = [
  {
    name: "basic",
    protocol: "openid-connect",
    attributes: { "include.in.token.scope": "false", "display.on.consent.screen": "false" },
    protocolMappers: [
      mapper("sub", "oidc-sub-mapper", { "userinfo.token.claim": "false" }),
      mapper("auth_time", "oidc-usersessionmodel-note-mapper", {
        "user.session.note": "AUTH_TIME",
        "claim.name": "auth_time",
        "jsonType.label": "long",
      }),
    ],
  },
  {
    name: "profile",
    protocol: "openid-connect",
    attributes: { "include.in.token.scope": "true", "display.on.consent.screen": "false" },
    protocolMappers: [
      property("username", "username", "preferred_username"),
      mapper("full name", "oidc-full-name-mapper", {}),
      // Roles in the token and userinfo, as many realms have them. Never read.
      mapper("realm roles", "oidc-usermodel-realm-role-mapper", {
        "claim.name": "roles",
        "jsonType.label": "String",
        multivalued: "true",
      }),
    ],
  },
  {
    name: "email",
    protocol: "openid-connect",
    attributes: { "include.in.token.scope": "true", "display.on.consent.screen": "false" },
    protocolMappers: [
      property("email", "email", "email"),
      property("email verified", "emailVerified", "email_verified", "boolean"),
    ],
  },
];

export function keycloakRealm(): Record<string, unknown> {
  const apiScopes = OFFERED.map(wire);
  return {
    realm: REALM,
    enabled: true,
    sslRequired: "none",
    accessTokenLifespan: 900,
    roles: {
      realm: [...ROLES, ...MATRIX_SERVICES, NOBODY].map((name) => ({ name })),
    },
    clientScopes: [
      ...STANDARD_SCOPES,
      audience("olliefms-audience", EXTERNAL_RESOURCE),
      audience("other-audience", OTHER_AUDIENCE),
      ...apiScopes.map(apiScope),
      ...FOREIGN.map(apiScope),
    ],
    scopeMappings: OFFERED.map((scope) => ({ clientScope: wire(scope), roles: scopeRoles(scope) })),
    clients: [
      ...[
        [WEB, "olliefms-audience"],
        [OTHER_WEB, "other-audience"],
      ].map(([clientId, aud]) => ({
        clientId,
        enabled: true,
        publicClient: true,
        standardFlowEnabled: true,
        directAccessGrantsEnabled: false,
        redirectUris: [REDIRECT_URI],
        attributes: { "pkce.code.challenge.method": "S256" },
        defaultClientScopes: ["basic", "profile", "email", aud],
        optionalClientScopes: [...apiScopes, ...FOREIGN],
      })),
      ...MATRIX_SERVICES.map((clientId) => ({
        clientId,
        enabled: true,
        publicClient: false,
        clientAuthenticatorType: "client-secret",
        secret: secretOf(clientId),
        serviceAccountsEnabled: true,
        standardFlowEnabled: false,
        directAccessGrantsEnabled: false,
        defaultClientScopes: ["basic", "olliefms-audience", ...SERVICE_SCOPES[clientId].map(wire)],
        optionalClientScopes: [],
      })),
    ],
    users: [
      ...MATRIX_USERS.map((user, index) => ({
        id: userId(index),
        username: user,
        email: matrixEmail(user),
        emailVerified: user !== "unverified",
        firstName: user,
        lastName: "Matrix",
        enabled: true,
        credentials: [{ type: "password", value: passwordOf(user), temporary: false }],
        realmRoles: [MATRIX_ROLE[user]],
      })),
      ...MATRIX_SERVICES.map((clientId) => ({
        username: `service-account-${clientId}`,
        enabled: true,
        serviceAccountClientId: clientId,
        realmRoles: [clientId],
      })),
    ],
  };
}
