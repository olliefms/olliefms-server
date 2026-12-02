// The Authentik blueprint the matrix imports, rendered from the catalog and the
// bundles at test time.
//
// How this configuration works, confirmed against this image's source:
// - Authentik puts every requested scope that has a scope mapping on the
//   provider into the access token's scope claim, unless a mapping returns a
//   scope claim of its own. So each API scope's mapping returns the filtered
//   scope: the requested names held by the bundles of the user's groups
//   (group attribute olliefms_scopes). Without it any user would get any
//   scope the provider offers.
// - aud is the provider's client id, and iss is per provider; one provider
//   serves people and service accounts, so OIDC_AUDIENCE and OIDC_CLIENT_IDS
//   name that client id.
// - Authentik has no verified-address notion and its default email mapping
//   says email_verified false; a custom mapping reads a user attribute.
// - Without a signing key a provider signs HS256 with the client secret,
//   which the server refuses: the provider names the self-signed key.
// - Subject mode user_username is a convenience for the matrix (known subs);
//   a real deployment keeps Authentik's default hashed user id or the uuid.
// Role claim path: groups (profile scope), never read by the server.
import { EXTERNAL_RESOURCE } from "../../../helpers/external.js";
import { MATRIX_ROLE, MATRIX_SERVICES, MATRIX_USERS, matrixEmail } from "../../fixture.js";
import { ALL_WIRE, FOREIGN, ROLES, serviceWire, wireBundle } from "../bundles.js";

export const APP = "olliefms";
export const CLIENT_ID = "fleet-web";
export const CLIENT_SECRET = "fleet-web-secret-for-the-matrix";
export const REDIRECT_URI = "http://127.0.0.1:9/callback";
export const appPasswordOf = (username: string) => `app-password-${username}-for-the-matrix`;
export const SCOPES_ATTRIBUTE = "olliefms_scopes";

// The expression every API scope's mapping runs.
export const FILTER_EXPRESSION = [
  "granted = set()",
  "for group in request.user.groups.all():",
  `    granted.update(group.attributes.get("${SCOPES_ATTRIBUTE}", []))`,
  'kept = [s for s in token.scope if not s.startswith("olliefms:") or s in granted]',
  'return {"scope": " ".join(sorted(kept))}',
  "",
].join("\n");

const EMAIL_EXPRESSION = [
  "return {",
  '    "email": request.user.email,',
  '    "email_verified": request.user.attributes.get("email_verified", False) is True,',
  "}",
  "",
].join("\n");

// A YAML tag (!Find, !KeyOf) in the rendered object.
class Tag {
  constructor(
    readonly tag: string,
    readonly value: unknown,
  ) {}
}
const find = (model: string, field: string, value: string) => new Tag("!Find", [model, [field, value]]);
const keyOf = (id: string) => new Tag("!KeyOf", id);

// The groups that carry a bundle: the four roles and one per integration.
export function groupScopes(): Record<string, string[]> {
  return {
    ...Object.fromEntries(ROLES.map((role) => [role, wireBundle(role)])),
    ...Object.fromEntries(MATRIX_SERVICES.map((client) => [client, serviceWire(client)])),
  };
}

export function authentikBlueprint(): { version: 1; metadata: { name: string }; entries: unknown[] } {
  const groups = groupScopes();
  const people = MATRIX_USERS.map((user) => ({
    username: user,
    email: matrixEmail(user),
    group: MATRIX_ROLE[user],
    type: "internal",
    verified: user !== "unverified",
  }));
  const services = MATRIX_SERVICES.map((client) => ({
    username: client,
    email: "",
    group: client,
    type: "service_account",
    verified: false,
  }));
  const scopeMapping = (name: string, expression: string) => ({
    model: "authentik_providers_oauth2.scopemapping",
    id: `scope ${name}`,
    identifiers: { name: `olliefms matrix: ${name}` },
    attrs: { scope_name: name, expression },
  });
  return {
    version: 1,
    metadata: { name: "olliefms auth matrix" },
    entries: [
      ...Object.entries(groups).map(([name, scopes]) => ({
        model: "authentik_core.group",
        id: `group ${name}`,
        identifiers: { name },
        attrs: { attributes: { [SCOPES_ATTRIBUTE]: scopes } },
      })),
      ...[...people, ...services].flatMap((user) => [
        {
          model: "authentik_core.user",
          id: `user ${user.username}`,
          identifiers: { username: user.username },
          attrs: {
            name: user.username,
            email: user.email,
            type: user.type,
            is_active: true,
            groups: [keyOf(`group ${user.group}`)],
            attributes: { email_verified: user.verified },
          },
        },
        {
          model: "authentik_core.token",
          identifiers: {
            identifier: `matrix-app-password-${user.username}`,
            intent: "app_password",
            expiring: false,
            user: keyOf(`user ${user.username}`),
          },
          attrs: { key: appPasswordOf(user.username) },
        },
      ]),
      scopeMapping("email", EMAIL_EXPRESSION),
      ...ALL_WIRE.map((name) => scopeMapping(name, FILTER_EXPRESSION)),
      ...FOREIGN.map((name) => scopeMapping(name, "return {}\n")),
      {
        model: "authentik_providers_oauth2.oauth2provider",
        id: "provider",
        identifiers: { name: APP },
        attrs: {
          authorization_flow: find(
            "authentik_flows.flow",
            "slug",
            "default-provider-authorization-implicit-consent",
          ),
          invalidation_flow: find("authentik_flows.flow", "slug", "default-provider-invalidation-flow"),
          client_type: "confidential",
          client_id: CLIENT_ID,
          client_secret: CLIENT_SECRET,
          redirect_uris: [{ matching_mode: "strict", url: REDIRECT_URI }],
          signing_key: find(
            "authentik_crypto.certificatekeypair",
            "name",
            "authentik Self-signed Certificate",
          ),
          sub_mode: "user_username",
          issuer_mode: "per_provider",
          access_token_validity: "minutes=15",
          // Must stay on: in this version the access token is built from the
          // ID token's claims, so turning it off also drops the filtered scope
          // from access tokens (a driver then gets every requested scope).
          // The ID token keeps scope but has no azp or client_id, so the
          // server refuses it as a bearer for the missing client claim.
          include_claims_in_id_token: true,
          property_mappings: [
            find(
              "authentik_providers_oauth2.scopemapping",
              "managed",
              "goauthentik.io/providers/oauth2/scope-openid",
            ),
            find(
              "authentik_providers_oauth2.scopemapping",
              "managed",
              "goauthentik.io/providers/oauth2/scope-profile",
            ),
            keyOf("scope email"),
            ...[...ALL_WIRE, ...FOREIGN].map((name) => keyOf(`scope ${name}`)),
          ],
        },
      },
      {
        model: "authentik_core.application",
        identifiers: { slug: APP },
        attrs: { name: "olliefms", provider: keyOf("provider"), meta_launch_url: EXTERNAL_RESOURCE },
      },
    ],
  };
}

// Block YAML with tags. Strings are JSON-quoted (valid YAML), except multi-line
// ones, which are literal blocks.
export function toYaml(value: unknown, indent = ""): string {
  const next = `${indent}  `;
  const scalar = (v: unknown): string | null => {
    if (v instanceof Tag) return `${v.tag} ${JSON.stringify(v.value)}`;
    if (typeof v === "string") {
      if (!v.includes("\n")) return JSON.stringify(v);
      return `|\n${v
        .replace(/\n$/, "")
        .split("\n")
        .map((line) => `${next}${line}`)
        .join("\n")}`;
    }
    if (v === null || typeof v !== "object") return JSON.stringify(v);
    if (Array.isArray(v) && v.length === 0) return "[]";
    if (!Array.isArray(v) && Object.keys(v).length === 0) return "{}";
    return null;
  };
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        const s = scalar(item);
        if (s !== null) return `${indent}- ${s}`;
        const body = toYaml(item, next);
        return `${indent}- ${body.slice(next.length)}`;
      })
      .join("\n");
  }
  return Object.entries(value as Record<string, unknown>)
    .map(([key, item]) => {
      const s = scalar(item);
      if (s !== null) return `${indent}${key}: ${s}`;
      return `${indent}${key}:\n${toYaml(item, next)}`;
    })
    .join("\n");
}
