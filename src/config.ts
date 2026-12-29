import { z } from "zod";
import {
  ISSUER_ALGORITHMS,
  type IssuerAlgorithm,
  type IssuerConfig,
  issuerUrlProblem,
  jwksUrlProblem,
} from "./core/auth/issuerConfig.js";
import { DEFAULT_SCOPE_PREFIX, SCOPE_PREFIX_PATTERN } from "./core/auth/prefix.js";
import {
  PROVISIONING_MODES,
  type ProvisioningConfig,
  type ProvisioningMode,
  type UserinfoMode,
} from "./core/auth/provisioningConfig.js";
import { isScope, SCOPE, scopeDef } from "./core/auth/scopes.js";
import { parseCidr } from "./core/http/clientAddress.js";
import { defaultGateway } from "./core/http/defaultGateway.js";
import { mcpResource } from "./http/mcpResource.js";
import type { RouteProvider } from "./routing/router.js";

const bool = z.enum(["true", "false"]).transform((v) => v === "true");
const int = (def: number) => z.coerce.number().int().positive().default(def);

// .env files copied from an older .env.example still carry this value.
const OLD_EXAMPLE_SECRET = "change-me-to-at-least-32-random-bytes-please";

const schema = z.object({
  DATABASE_URL: z.string().url(),
  AUTH_SECRET: z
    .string()
    .min(32, "AUTH_SECRET must be at least 32 characters")
    .refine(
      (s) => s !== OLD_EXAMPLE_SECRET,
      "AUTH_SECRET is the old .env.example placeholder; generate one with `openssl rand -base64 32`",
    ),
  PUBLIC_BASE_URL: z
    .string()
    .url()
    .transform((u) => u.replace(/\/+$/, "")),
  RP_ID: z.string().min(1),
  PORT: int(3000),
  AUTH_LOCAL_SIGNIN: bool.default(true),
  // Set and empty is a choice (plain scope names), so only unset takes the default.
  OIDC_SCOPE_PREFIX: z
    .string()
    .refine(
      (s) => s === "" || SCOPE_PREFIX_PATTERN.test(s),
      `OIDC_SCOPE_PREFIX must be empty or match ${SCOPE_PREFIX_PATTERN.source}`,
    )
    .default(DEFAULT_SCOPE_PREFIX),
});

// Every OIDC_* name the server reads. Any other is a boot error in either mode,
// so a misspelled or retired setting (OIDC_ISSUERS_FILE) is not silently ignored.
const OIDC_SETTINGS = [
  "OIDC_ISSUER",
  "OIDC_AUDIENCE",
  "OIDC_CLIENT_IDS",
  "OIDC_ALGORITHMS",
  "OIDC_JWKS_URI",
  "OIDC_CLOCK_TOLERANCE_SECONDS",
  "OIDC_REQUIRE_AT_JWT",
  "OIDC_SCOPE_CLAIM",
  "OIDC_SCOPE_PREFIX",
  "OIDC_PROVISIONING",
  "OIDC_BOOTSTRAP_SUBJECT",
  "OIDC_USERINFO",
] as const;
// Applies in both modes.
const BOTH_MODES = new Set<string>(["OIDC_SCOPE_PREFIX"]);

const DEFAULT_ALGORITHMS: IssuerAlgorithm[] = ["RS256", "ES256", "PS256", "EdDSA"];
const MAX_CLOCK_TOLERANCE_SECONDS = 600;
const SCOPE_CLAIM_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_SUBJECT_LENGTH = 1024;
// C0, DEL and C1 control characters.
const CONTROL = /\p{Cc}/u;

class ConfigError extends Error {
  constructor(name: string, message: string) {
    super(`Invalid configuration: ${name}: ${message}`);
  }
}

// Messages name the setting and the rule, never the value.
const fail = (name: string, message: string): never => {
  throw new ConfigError(name, message);
};

// Kept as given: an issuer is compared with iss exactly.
function checkedUrl(name: string, value: string, problem: string | null): string {
  return problem ? fail(name, problem) : value;
}

function origin(name: string, value: string): string {
  let parsed: string;
  try {
    parsed = new URL(value).origin;
  } catch {
    return fail(name, "must be an origin, such as https://fleet.example.com");
  }
  if (parsed !== value) {
    fail(name, "must be an origin with no path and no trailing slash, such as https://fleet.example.com");
  }
  return value;
}

const list = (value: string) =>
  value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const isSet = (value: string | undefined): value is string => value !== undefined && value !== "";

// A web origin as written: a scheme, an authority, and at most one slash. What
// follows an authority (a path, query or fragment), user information, a
// backslash, whitespace and wildcards all fail it.
const WEB_ORIGIN = /^https?:\/\/[^/\\?#@*\s\p{Cc}]+\/?$/iu;

// An origin of each tenant's: {tenant}, its slug, as the whole first label of
// the host name. The rest must have a dot of its own (or be localhost), so a slug
// never completes a name under a top-level domain. A suffix shared by strangers
// (co.uk, run.app) is not recognized: the domain has to be the operator's.
export const TENANT_ORIGIN = /^(https?:\/\/)\{tenant\}\.(?=localhost(?:[:/]|$)|[^/:.?#\\@]+\.[^/:.?#\\@])/i;

// Whether a slug ({tenant}) or an address ({base_url}) filled in here can only
// ever name the tenant's own place: {base_url} is the whole start of the URI,
// and {tenant} is the whole first label of the host (as in CORS_ORIGINS) or comes
// after the host. Anywhere else a slug someone picks at sign-up could complete a
// stranger's host name.
export function wellPlaced(uri: string): boolean {
  const own = uri.startsWith("{base_url}");
  const rest = own ? uri.slice("{base_url}".length) : uri.replace(TENANT_ORIGIN, "$1");
  if (rest.includes("{base_url}")) return false;
  if (own) return rest === "" || rest.startsWith("/");
  const beforePath = /^[^:/?#\\]*:(?:\/\/[^/?#\\]*)?/.exec(rest)?.[0];
  return beforePath !== undefined && !beforePath.includes("{");
}

// The browser origins CORS answers, each as a browser sends it in Origin:
// scheme://host[:port], lowercased, without a default port. One with {tenant}
// keeps it, and is read as the current tenant's (tenantConfig, src/tenancy/urls.ts).
function corsOrigins(value: string | undefined): string[] {
  const invalid = () =>
    fail(
      "CORS_ORIGINS",
      "must be a comma list of exact http or https origins, such as https://app.example.com, or " +
        "https://{tenant}.app.example.com for each tenant's own; no path, wildcard or null",
    );
  const origins = list(value ?? "").map((entry) => {
    const perTenant = TENANT_ORIGIN.test(entry);
    const url = perTenant ? entry.replace(TENANT_ORIGIN, "$1") : entry;
    if (!WEB_ORIGIN.test(url) || /[{}]/.test(url)) return invalid();
    try {
      const { origin } = new URL(url);
      return perTenant ? origin.replace("://", "://{tenant}.") : origin;
    } catch {
      return invalid();
    }
  });
  return [...new Set(origins)];
}

// ACCOUNT_URL: where a company manages its account with whoever hosts this
// server (its plan, its payments), and switches a closed one back on. {tenant}
// is the company's slug: the first part of the host name, or after the host.
function accountUrl(value: string | undefined): string | null {
  if (!isSet(value)) return null;
  const invalid = () =>
    fail(
      "ACCOUNT_URL",
      "must be an https URL with no credentials; {tenant}, the company's slug, may be the first part of its " +
        "host name or come after the host",
    );
  const written = (value as string).trim();
  const sample = written.replaceAll("{tenant}", "tenant-slug");
  let url: URL;
  try {
    url = new URL(sample);
  } catch {
    return invalid();
  }
  const local = url.protocol === "http:" && url.hostname === "localhost";
  if ((url.protocol !== "https:" && !local) || url.username || url.password || /[{}]/.test(sample))
    return invalid();
  const host = /^[a-z]+:\/\/([^/?#]*)/i.exec(written)?.[1] ?? "";
  if (host.replace(/^\{tenant\}\.(?=[^.]+\.)/, "").includes("{")) return invalid();
  return written;
}

// Demos made for each visitor (docs/operations/demo-company.md), where they are
// and at most how many at a time. Null, the default: nobody can start one.
function demoVisitorsConfig(env: NodeJS.ProcessEnv) {
  const pattern = (name: string): string | null => {
    const value = env[name]?.trim();
    if (!value) return null;
    const written = /^(https?):\/\/\{tenant\}\.([a-z0-9.-]+)(:\d+)?\/?$/i.exec(value);
    if (!written || (written[1] === "http" && !/(^|\.)localhost$/.test(written[2] as string)))
      return fail(name, "must be https://{tenant}. and a host name, with nothing after it");
    return value.replace(/\/$/, "");
  };
  const url = pattern("DEMO_VISITOR_URL");
  const max = wholeIn("DEMO_VISITORS_MAX", env.DEMO_VISITORS_MAX, 1, 500, 40);
  if (url !== null && isSet(env.OIDC_ISSUER))
    fail("DEMO_VISITOR_URL", "needs the built-in identity provider, which is off when OIDC_ISSUER is set");
  const privacy = env.DEMO_PRIVACY_URL?.trim() || null;
  if (privacy !== null && !(/^https:\/\/[^\s{}]+$/i.test(privacy) && URL.canParse(privacy)))
    fail("DEMO_PRIVACY_URL", "must be an https URL, such as https://example.com/privacy");
  return url === null ? null : { url, max, privacyUrl: privacy };
}
export type DemoVisitorsConfig = NonNullable<ReturnType<typeof demoVisitorsConfig>>;
// OFFICE_APP_URL and DRIVER_APP_URL: where people open each app, for the "Sign
// in" links on the pages an account link ends on (src/idp/waysIn.ts). As
// written: tenantConfig (src/tenancy/urls.ts) fills the placeholders in.
function appUrl(name: string, value: string | undefined): string | null {
  if (!isSet(value)) return null;
  const invalid = () =>
    fail(
      name,
      "must be an http or https URL with no credentials, such as https://app.example.com/; it may start with " +
        "{base_url}, and {tenant} may be the first part of its host name or come after the host",
    );
  const written = value.trim();
  if (!wellPlaced(written)) return invalid();
  const sample = written.replace("{base_url}", "https://example.com").replaceAll("{tenant}", "example");
  if (/[{}\\\s]/.test(sample) || !/^https?:\/\//i.test(sample) || !URL.canParse(sample)) return invalid();
  const url = new URL(sample);
  return url.username || url.password ? invalid() : written;
}

function issuerConfig(env: NodeJS.ProcessEnv, apiResource: string): IssuerConfig | null {
  for (const name of Object.keys(env)) {
    if (name.startsWith("OIDC_") && !(OIDC_SETTINGS as readonly string[]).includes(name)) {
      fail(name, "unknown setting; this server trusts one issuer, set with OIDC_ISSUER");
    }
  }
  const issuer = env.OIDC_ISSUER;
  if (!isSet(issuer)) {
    for (const name of OIDC_SETTINGS) {
      if (!BOTH_MODES.has(name) && isSet(env[name])) fail(name, "is set but OIDC_ISSUER is not");
    }
    return null;
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith("IDP_") && isSet(env[name])) {
      fail(name, "configures the built-in identity provider, which is off when OIDC_ISSUER is set");
    }
  }

  const audienceSet = isSet(env.OIDC_AUDIENCE);
  const named = audienceSet ? list(env.OIDC_AUDIENCE as string) : [apiResource];
  if (named.length === 0) fail("OIDC_AUDIENCE", "names no audience");

  // The API's second name (src/http/mcpResource.ts) goes with its first: a
  // token for the MCP address is a token for this API. An operator who names
  // other audiences only (a client id, say) names this one too if it is wanted.
  const audiences = named.includes(apiResource) ? [...new Set([...named, mcpResource(apiResource)])] : named;

  let clientIds = isSet(env.OIDC_CLIENT_IDS) ? list(env.OIDC_CLIENT_IDS as string) : [];
  if (clientIds.includes("*")) {
    if (clientIds.length !== 1) fail("OIDC_CLIENT_IDS", "* stands alone; it means any client");
    // An audience that is a client id is then the only client check left, and
    // any other client of that audience would pass.
    if (
      audienceSet &&
      !(
        named.includes(apiResource) && named.every((n) => n === apiResource || n === mcpResource(apiResource))
      )
    ) {
      fail("OIDC_CLIENT_IDS", "* is allowed only when OIDC_AUDIENCE is API_RESOURCE");
    }
    clientIds = [];
  }

  let algorithms = DEFAULT_ALGORITHMS;
  if (isSet(env.OIDC_ALGORITHMS)) {
    const named = list(env.OIDC_ALGORITHMS as string);
    if (named.length === 0) fail("OIDC_ALGORITHMS", "names no algorithm");
    for (const alg of named) {
      if (!(ISSUER_ALGORITHMS as readonly string[]).includes(alg)) {
        fail("OIDC_ALGORITHMS", `only ${ISSUER_ALGORITHMS.join(", ")} are accepted`);
      }
    }
    algorithms = [...new Set(named)] as IssuerAlgorithm[];
  }

  let clockToleranceSeconds = 60;
  if (isSet(env.OIDC_CLOCK_TOLERANCE_SECONDS)) {
    const raw = env.OIDC_CLOCK_TOLERANCE_SECONDS as string;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n > MAX_CLOCK_TOLERANCE_SECONDS) {
      fail(
        "OIDC_CLOCK_TOLERANCE_SECONDS",
        `must be a whole number of seconds, 0 to ${MAX_CLOCK_TOLERANCE_SECONDS}`,
      );
    }
    clockToleranceSeconds = n;
  }

  let requireAtJwt = false;
  if (isSet(env.OIDC_REQUIRE_AT_JWT)) {
    const raw = env.OIDC_REQUIRE_AT_JWT;
    if (raw !== "true" && raw !== "false") fail("OIDC_REQUIRE_AT_JWT", "must be true or false");
    requireAtJwt = raw === "true";
  }

  let scopeClaim: string | null = null;
  if (isSet(env.OIDC_SCOPE_CLAIM)) {
    const raw = env.OIDC_SCOPE_CLAIM as string;
    if (!SCOPE_CLAIM_PATTERN.test(raw)) fail("OIDC_SCOPE_CLAIM", "must be a claim name");
    scopeClaim = raw;
  }

  checkedUrl("OIDC_ISSUER", issuer, issuerUrlProblem(issuer));
  const jwks = env.OIDC_JWKS_URI;
  const jwksUri = isSet(jwks) ? checkedUrl("OIDC_JWKS_URI", jwks, jwksUrlProblem(jwks, issuer)) : null;

  return {
    issuer,
    audiences,
    clientIds,
    algorithms,
    jwksUri,
    clockToleranceSeconds,
    requireAtJwt,
    scopeClaim,
  };
}

// The built-in identity provider's settings, built-in mode only. Every IDP_*
// name the server reads; any other is a boot error, so a misspelled one is not
// silently ignored.
const IDP_SETTINGS = [
  "IDP_ISSUER",
  "IDP_SIGNING_ALG",
  "IDP_ACCESS_TOKEN_TTL",
  "IDP_CLIENTS_FILE",
  "IDP_TENANT_CLIENTS_FILE",
  "IDP_INSTANCE_NAME",
  "IDP_LOGO_FILE",
  "IDP_BOOTSTRAP_OWNER_USERNAME",
  "IDP_BOOTSTRAP_OWNER_PASSWORD_FILE",
  "IDP_DCR",
  "IDP_DCR_SCOPES",
  "IDP_CIMD",
  "IDP_CIMD_HOSTS",
  "IDP_CIMD_SCOPES",
  "IDP_COMPANY_SIGN_IN_CIDRS",
] as const;
export const IDP_SIGNING_ALGORITHMS = ["RS256", "ES256"] as const;
export type IdpSigningAlgorithm = (typeof IDP_SIGNING_ALGORITHMS)[number];
// The authorization server is mounted at this path, so the issuer's path is it.
export const IDP_ISSUER_PATH = "/idp";
export const DEFAULT_IDP_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const MIN_IDP_ACCESS_TOKEN_TTL_SECONDS = 60;
const MAX_IDP_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

export type IdpConfig = {
  // The iss of every token the built-in identity provider signs, compared
  // exactly. Its path is /idp.
  issuer: string;
  signingAlg: IdpSigningAlgorithm;
  accessTokenTtlSeconds: number;
  // The default tenant's clients. Null: no seed file.
  clientsFile: string | null;
  // Every other tenant's clients, one file for them all. Null: none.
  tenantClientsFile: string | null;
  // What the sign-in, consent and sign-out pages call this server.
  instanceName: string;
  // A PNG, JPEG or WebP image the pages show, read once at boot (src/idp/branding.ts).
  // Null: no logo.
  logoFile: string | null;
  // The first owner, created at boot only while the IdP has no users at all
  // (src/idp/bootstrap.ts). The username's form is checked there. Null: none.
  bootstrapOwner: { username: string; passwordFile: string } | null;
  // Dynamic client registration (IDP_DCR=on), with the API scopes a client
  // that registers itself may ask for (IDP_DCR_SCOPES), prefixed; OpenID
  // Connect scopes are allowed besides. Null: off.
  dcr: { scopes: string[] } | null;
  // Client ID Metadata Documents (IDP_CIMD=on): a program whose client id is
  // the https address of a document describing it (src/idp/clientMetadata.ts).
  // hosts: the hosts such an address may be on (IDP_CIMD_HOSTS), null for any.
  // scopes: the API scopes it may ask for (IDP_CIMD_SCOPES), prefixed, null
  // for whatever its person may do. Null: off.
  cimd: { hosts: string[] | null; scopes: string[] | null } | null;
  // Private networks a company's own sign-in server may be on
  // (IDP_COMPANY_SIGN_IN_CIDRS). Empty: public addresses only.
  companySignInCidrs: string[];
};

export const DEFAULT_IDP_INSTANCE_NAME = "OllieFMS";
const MAX_INSTANCE_NAME_LENGTH = 64;

// A file path setting: no surrounding whitespace, no control characters.
function pathSetting(env: NodeJS.ProcessEnv, name: string): string | null {
  if (!isSet(env[name])) return null;
  const raw = env[name] as string;
  if (raw.trim() !== raw || CONTROL.test(raw)) {
    fail(name, "must be a path with no surrounding whitespace or control characters");
  }
  return raw;
}

// Whether host is rpId or a subdomain of it: a passkey made for rpId is usable
// on that host only then (WebAuthn's RP ID rule).
export function hostWithinRpId(host: string, rpId: string): boolean {
  const h = host.toLowerCase();
  const rp = rpId.toLowerCase();
  return h === rp || h.endsWith(`.${rp}`);
}

// IDP_DCR and IDP_DCR_SCOPES. A self-registered client is a stranger's: it
// may never ask a person for system:admin, company:export, company:import or users:write, nor for a scope no
// person holds or none may be given.
const DCR_NEVER = new Set<string>([
  SCOPE.systemAdmin,
  SCOPE.companyExport,
  SCOPE.companyImport,
  SCOPE.usersWrite,
  SCOPE.devicesWrite,
  SCOPE.webhooksWrite,
]);

function dcrConfig(env: NodeJS.ProcessEnv, prefix: string): IdpConfig["dcr"] {
  let on = false;
  if (isSet(env.IDP_DCR)) {
    if (env.IDP_DCR !== "on" && env.IDP_DCR !== "off") fail("IDP_DCR", "must be on or off");
    on = env.IDP_DCR === "on";
  }
  if (!on) {
    if (isSet(env.IDP_DCR_SCOPES)) fail("IDP_DCR_SCOPES", "is set but IDP_DCR is not on");
    return null;
  }
  const names = isSet(env.IDP_DCR_SCOPES)
    ? (env.IDP_DCR_SCOPES as string).split(/[\s,]+/).filter(Boolean)
    : [];
  if (!names.length)
    fail("IDP_DCR_SCOPES", "is required with IDP_DCR=on: the API scopes such a client may ask for");
  // Account administration, and devices and webhooks: credentials or
  // outbound effects that outlive the OAuth grant.
  return { scopes: grantableScopes("IDP_DCR_SCOPES", names, prefix, DCR_NEVER) };
}

// A setting's scope names, prefixed or not, as wire names: each one a person
// can hold and grant, and none of those refused.
function grantableScopes(
  setting: string,
  names: readonly string[],
  prefix: string,
  refused: ReadonlySet<string> = new Set(),
): string[] {
  const scopes = names.map((value) => {
    const name = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (!isScope(name)) return fail(setting, "names a scope that is not in the catalog (docs/scopes.md)");
    const def = scopeDef(name);
    if (refused.has(name)) {
      return fail(setting, `${name} is never offered to a client that registered itself`);
    }
    if (def.backlog || def.retired || def.serviceAccountsOnly || def.operatorOnly) {
      return fail(setting, `${name} is not a scope a person can grant`);
    }
    return `${prefix}${name}`;
  });
  return [...new Set(scopes)];
}

const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

// IDP_CIMD, IDP_CIMD_HOSTS and IDP_CIMD_SCOPES. Unlike a client that
// registered itself, one of these is known by an address its publisher
// controls, and people use it to have an agent do what they do themselves: so
// by default it may ask for all its person holds, and the person decides.
function cimdConfig(env: NodeJS.ProcessEnv, prefix: string): IdpConfig["cimd"] {
  if (isSet(env.IDP_CIMD) && env.IDP_CIMD !== "on" && env.IDP_CIMD !== "off") {
    fail("IDP_CIMD", "must be on or off");
  }
  if (env.IDP_CIMD !== "on") {
    for (const name of ["IDP_CIMD_HOSTS", "IDP_CIMD_SCOPES"]) {
      if (isSet(env[name])) fail(name, "is set but IDP_CIMD is not on");
    }
    return null;
  }
  // The entries, or null for * (and for unset).
  const listOf = (setting: string): string[] | null => {
    if (!isSet(env[setting])) return null;
    const entries = (env[setting] as string).split(/[\s,]+/).filter(Boolean);
    if (!entries.length) fail(setting, "names nothing");
    if (!entries.includes("*")) return entries;
    return entries.length === 1 ? null : fail(setting, "* stands alone");
  };
  const hosts = listOf("IDP_CIMD_HOSTS")?.map((host) => host.toLowerCase()) ?? null;
  if (hosts?.some((host) => !HOST_NAME.test(host))) {
    fail("IDP_CIMD_HOSTS", "must list host names, such as claude.ai: no scheme, port, path or wildcard");
  }
  const names = listOf("IDP_CIMD_SCOPES");
  return {
    hosts: hosts && [...new Set(hosts)],
    scopes: names && grantableScopes("IDP_CIMD_SCOPES", names, prefix),
  };
}

function idpConfig(env: NodeJS.ProcessEnv, publicBaseUrl: string, rpId: string, prefix: string): IdpConfig {
  for (const name of Object.keys(env)) {
    if (name.startsWith("IDP_") && !(IDP_SETTINGS as readonly string[]).includes(name)) {
      fail(name, "unknown setting");
    }
  }
  const derived = `${publicBaseUrl}${IDP_ISSUER_PATH}`;
  const issuer = isSet(env.IDP_ISSUER) ? (env.IDP_ISSUER as string) : derived;
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return fail("IDP_ISSUER", "must be an absolute URL");
  }
  // The rules of an external issuer, except that plain http is also accepted on
  // the server's own public origin: a server PUBLIC_BASE_URL already serves over
  // http is no safer for its issuer being refused.
  const problem = issuerUrlProblem(issuer);
  const ownOrigin = url.origin === new URL(publicBaseUrl).origin && url.protocol === "http:";
  if (problem && !(ownOrigin && issuerUrlProblem(issuer.replace(/^http:/, "https:")) === null)) {
    fail("IDP_ISSUER", problem);
  }
  // Written as a URL parser writes it, because iss is compared exactly and every
  // endpoint URL is built from the parsed form: a lowercase host, no default
  // port, no dot segment and nothing escaped that need not be.
  if (issuer !== `${url.origin}${url.pathname}`) {
    fail(
      "IDP_ISSUER",
      "must be in canonical form: a lowercase host, no default port, no dot segments, no needless escapes",
    );
  }
  const path = url.pathname;
  // The server answers the issuer's endpoints at /idp, so a proxy may change
  // the origin but not the path. Without a trailing slash: iss is compared exactly.
  if (path !== IDP_ISSUER_PATH || !issuer.endsWith(IDP_ISSUER_PATH)) {
    fail(
      "IDP_ISSUER",
      `must be an origin followed by ${IDP_ISSUER_PATH}, such as https://fleet.example.com${IDP_ISSUER_PATH}; ` +
        "set it when PUBLIC_BASE_URL has a path",
    );
  }

  let signingAlg: IdpSigningAlgorithm = "RS256";
  if (isSet(env.IDP_SIGNING_ALG)) {
    const raw = env.IDP_SIGNING_ALG as string;
    if (!(IDP_SIGNING_ALGORITHMS as readonly string[]).includes(raw)) {
      fail("IDP_SIGNING_ALG", `must be one of ${IDP_SIGNING_ALGORITHMS.join(", ")}`);
    }
    signingAlg = raw as IdpSigningAlgorithm;
  }

  let accessTokenTtlSeconds = DEFAULT_IDP_ACCESS_TOKEN_TTL_SECONDS;
  if (isSet(env.IDP_ACCESS_TOKEN_TTL)) {
    const raw = env.IDP_ACCESS_TOKEN_TTL as string;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < MIN_IDP_ACCESS_TOKEN_TTL_SECONDS || n > MAX_IDP_ACCESS_TOKEN_TTL_SECONDS) {
      fail(
        "IDP_ACCESS_TOKEN_TTL",
        `must be a whole number of seconds, ${MIN_IDP_ACCESS_TOKEN_TTL_SECONDS} to ${MAX_IDP_ACCESS_TOKEN_TTL_SECONDS}`,
      );
    }
    accessTokenTtlSeconds = n;
  }

  const clientsFile = pathSetting(env, "IDP_CLIENTS_FILE");
  const tenantClientsFile = pathSetting(env, "IDP_TENANT_CLIENTS_FILE");
  const logoFile = pathSetting(env, "IDP_LOGO_FILE");
  const ownerName = isSet(env.IDP_BOOTSTRAP_OWNER_USERNAME)
    ? (env.IDP_BOOTSTRAP_OWNER_USERNAME as string)
    : null;
  const ownerFile = pathSetting(env, "IDP_BOOTSTRAP_OWNER_PASSWORD_FILE");
  if (ownerName !== null && ownerFile === null) {
    fail("IDP_BOOTSTRAP_OWNER_PASSWORD_FILE", "is needed with IDP_BOOTSTRAP_OWNER_USERNAME");
  }
  if (ownerName === null && ownerFile !== null) {
    fail("IDP_BOOTSTRAP_OWNER_USERNAME", "is needed with IDP_BOOTSTRAP_OWNER_PASSWORD_FILE");
  }
  const bootstrapOwner =
    ownerName !== null && ownerFile !== null ? { username: ownerName, passwordFile: ownerFile } : null;

  let instanceName = DEFAULT_IDP_INSTANCE_NAME;
  if (isSet(env.IDP_INSTANCE_NAME)) {
    const raw = env.IDP_INSTANCE_NAME as string;
    if (raw.trim() !== raw || raw.length > MAX_INSTANCE_NAME_LENGTH || CONTROL.test(raw)) {
      fail(
        "IDP_INSTANCE_NAME",
        `must be at most ${MAX_INSTANCE_NAME_LENGTH} characters, with no surrounding whitespace or control characters`,
      );
    }
    instanceName = raw;
  }

  // Passkey sign-in at the issuer checks the assertion against RP_ID and the
  // issuer's origin, so the issuer must be a host a passkey for RP_ID can serve.
  if (!hostWithinRpId(url.hostname, rpId)) {
    fail("IDP_ISSUER", "its host must be RP_ID or a subdomain of RP_ID, or passkey sign-in cannot work");
  }
  const dcr = dcrConfig(env, prefix);
  const cimd = cimdConfig(env, prefix);
  const companySignInCidrs = listOf(env.IDP_COMPANY_SIGN_IN_CIDRS);
  for (const c of companySignInCidrs) {
    if (!CIDR.test(c)) fail("IDP_COMPANY_SIGN_IN_CIDRS", `${c} is not a network in CIDR form`);
  }
  return {
    issuer,
    signingAlg,
    accessTokenTtlSeconds,
    clientsFile,
    tenantClientsFile,
    instanceName,
    logoFile,
    bootstrapOwner,
    dcr,
    cimd,
    companySignInCidrs,
  };
}

// How an unmapped (issuer, sub) is handled, external mode only. See
// src/core/auth/provisioning.ts.
function provisioningConfig(env: NodeJS.ProcessEnv): ProvisioningConfig {
  let mode: ProvisioningMode = "off";
  if (isSet(env.OIDC_PROVISIONING)) {
    const raw = env.OIDC_PROVISIONING as string;
    if (!(PROVISIONING_MODES as readonly string[]).includes(raw)) {
      fail("OIDC_PROVISIONING", `must be one of ${PROVISIONING_MODES.join(", ")}`);
    }
    mode = raw as ProvisioningMode;
  }
  let userinfo: UserinfoMode = "auto";
  if (isSet(env.OIDC_USERINFO)) {
    const raw = env.OIDC_USERINFO as string;
    if (raw !== "auto" && raw !== "off") fail("OIDC_USERINFO", "must be auto or off");
    userinfo = raw as UserinfoMode;
  }
  let bootstrapSubject: string | null = null;
  if (isSet(env.OIDC_BOOTSTRAP_SUBJECT)) {
    const raw = env.OIDC_BOOTSTRAP_SUBJECT as string;
    // Compared with sub exactly, so it is kept as given, and refused where it
    // could not be what the operator meant.
    if (raw.trim() !== raw) {
      fail("OIDC_BOOTSTRAP_SUBJECT", "must not be blank or have leading or trailing whitespace");
    }
    if (raw.length > MAX_SUBJECT_LENGTH || CONTROL.test(raw)) {
      fail(
        "OIDC_BOOTSTRAP_SUBJECT",
        `must be at most ${MAX_SUBJECT_LENGTH} characters with no control characters`,
      );
    }
    bootstrapSubject = raw;
  }
  return { mode, bootstrapSubject, userinfo };
}

export const DEFAULT_DEVICE_CREDENTIAL_MINUTES = 60;
const MAX_DEVICE_CREDENTIAL_MINUTES = 24 * 60;

// How long an olldv_ bearer from a device unlock lives. A whole number of
// minutes, 1 to 1440, written as digits only.
function deviceCredentialMinutes(env: NodeJS.ProcessEnv): number {
  const raw = env.DEVICE_CREDENTIAL_MINUTES;
  if (raw === undefined || raw === "") return DEFAULT_DEVICE_CREDENTIAL_MINUTES;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < 1 || n > MAX_DEVICE_CREDENTIAL_MINUTES) {
    fail(
      "DEVICE_CREDENTIAL_MINUTES",
      `must be a whole number of minutes, 1 to ${MAX_DEVICE_CREDENTIAL_MINUTES}`,
    );
  }
  return n;
}

const MAX_DATABASE_WAIT_SECONDS = 3600;

// How long boot waits for a database that does not answer yet. 0 does not wait.
function databaseWaitSeconds(env: NodeJS.ProcessEnv): number {
  const raw = env.DATABASE_WAIT_SECONDS;
  if (raw === undefined || raw === "") return 60;
  if (!/^\d+$/.test(raw) || Number(raw) > MAX_DATABASE_WAIT_SECONDS) {
    fail("DATABASE_WAIT_SECONDS", `must be a whole number of seconds, 0 to ${MAX_DATABASE_WAIT_SECONDS}`);
  }
  return Number(raw);
}

// TRUSTED_PROXY_SECRET: what a trusted proxy sends in X-OllieFMS-Proxy-Secret.
// Letters, digits and symbols a header and a proxy's config take unquoted.
function trustedProxySecret(value: string | undefined): string | null {
  if (value === undefined || value === "") return null;
  if (!/^[A-Za-z0-9+/=_.~-]{32,512}$/.test(value)) {
    fail(
      "TRUSTED_PROXY_SECRET",
      "must be 32 to 512 letters, digits or + / = _ . ~ -; generate one with `openssl rand -hex 32`",
    );
  }
  return value;
}

// TRUSTED_PROXIES: a comma list of CIDR blocks (or single addresses). Only a
// request whose socket peer is in one of them has its X-Forwarded-For read.
// The word gateway stands for the gateway of the container's network, whose
// address can change each time the network is made. Outside a container it is
// the router, which the guides warn of: not every runtime can be told apart.
function trustedProxies(value: string | undefined): string[] {
  return list(value ?? "").map((entry) => {
    if (entry === "gateway") {
      return (
        defaultGateway() ??
        fail("TRUSTED_PROXIES", "gateway works only in a container whose network has an IPv4 gateway")
      );
    }
    if (parseCidr(entry) === null) {
      fail(
        "TRUSTED_PROXIES",
        "must be a comma list of IP addresses or CIDR blocks, such as 127.0.0.1/32,::1/128, or gateway",
      );
    }
    return entry;
  });
}

// RATE_LIMIT: the per-network limiter (src/core/http/limiter.ts), exactly on
// or off; unset or empty is on. Off mounts no class at all. It never touches
// the sign-in limiter, the dynamic registration database caps or the body
// limits.
function rateLimit(value: string | undefined): "on" | "off" {
  if (!isSet(value)) return "on";
  if (value !== "on" && value !== "off") return fail("RATE_LIMIT", "must be on or off");
  return value;
}

// RATE_LIMIT_STORE: where the per-network limiter keeps its buckets. memory
// (the default) is per process; postgres shares them between instances.
export const RATE_LIMIT_STORES = ["memory", "postgres"] as const;
function rateLimitStore(value: string | undefined): (typeof RATE_LIMIT_STORES)[number] {
  if (!isSet(value)) return "memory";
  if (value !== "memory" && value !== "postgres")
    return fail("RATE_LIMIT_STORE", "must be memory or postgres");
  return value;
}

function onOff(name: string, value: string | undefined): boolean {
  if (!isSet(value)) return true;
  if (value !== "on" && value !== "off") return fail(name, "must be on or off");
  return value === "on";
}

function serviceUrl(name: string, value: string | undefined, fallback: string): string {
  if (!isSet(value)) return fallback;
  let url: URL;
  try {
    url = new URL(value as string);
  } catch {
    return fail(name, "must be an http or https URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") fail(name, "must be an http or https URL");
  if (url.username || url.password || url.search || url.hash) {
    fail(name, "must have no credentials, query or fragment");
  }
  return url.toString().replace(/\/+$/, "");
}

export const DEFAULT_CENSUS_GEOCODER_URL = "https://geocoding.geo.census.gov";
export const DEFAULT_NOMINATIM_URL = "https://nominatim.openstreetmap.org";

// Facility geocoding (src/facilities/geocode.ts). Null with GEOCODING=off: no
// geocoder runs, and facilities without coordinates stay pending until it is
// on again. GEOCODING_CONTACT is an email address sent to Nominatim, whose
// usage policy asks for a way to reach the operator of a busy client.
function geocodingConfig(env: NodeJS.ProcessEnv) {
  if (!onOff("GEOCODING", env.GEOCODING)) return null;
  const contact = isSet(env.GEOCODING_CONTACT) ? (env.GEOCODING_CONTACT as string).trim() : null;
  if (contact !== null && !/^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(contact)) {
    fail("GEOCODING_CONTACT", "must be an email address");
  }
  return {
    censusUrl: serviceUrl("CENSUS_GEOCODER_URL", env.CENSUS_GEOCODER_URL, DEFAULT_CENSUS_GEOCODER_URL),
    nominatimUrl: serviceUrl("NOMINATIM_URL", env.NOMINATIM_URL, DEFAULT_NOMINATIM_URL),
    contact,
  };
}

export const DEFAULT_ORS_URL = "https://api.heigit.org/openrouteservice";

// Whether empty miles are filled in from the truck route: auto only from a
// routing service, all from the built-in map of main roads too, suggest never.
// A tunable a tenant may override.
export const MILES_FILL_MODES = ["auto", "all", "suggest"] as const;
export type MilesFillMode = (typeof MILES_FILL_MODES)[number];

function milesConfig(env: NodeJS.ProcessEnv) {
  const fill = isSet(env.MILES_FILL) ? (env.MILES_FILL as string) : "auto";
  if (!(MILES_FILL_MODES as readonly string[]).includes(fill))
    fail("MILES_FILL", "must be auto, all or suggest");
  return { fill: fill as MilesFillMode };
}

export type RoutingConfig =
  | { provider: Exclude<RouteProvider, "highways">; url: string; apiKey: string | null; standIn: boolean }
  | { provider: "highways" };

// Truck routes and suggested miles (src/routing/): one service, chosen by whose
// setting is there. With none, the default, the server's own map of main roads,
// so no stop's location leaves it; null when that is turned off too. standIn: that
// map answers while the service can't.
function routingConfig(env: NodeJS.ProcessEnv): RoutingConfig | null {
  const own = !isSet(env.HIGHWAY_MAP) || onOff("HIGHWAY_MAP", env.HIGHWAY_MAP);
  const [name, other] = ["VALHALLA_URL", "OSRM_URL", "ORS_URL"].filter((n) => isSet(env[n]));
  // A key alone names the hosted openrouteservice, but only when no service is
  // named by its address: one left over from version 2 must not stop a boot.
  if (name === undefined && !isSet(env.ORS_API_KEY)) return own ? { provider: "highways" } : null;
  if (other) return fail(other, `names a second routing service beside ${name}; set one`);
  if (name === "VALHALLA_URL" || name === "OSRM_URL") {
    return {
      provider: name === "OSRM_URL" ? "osrm" : "valhalla",
      url: serviceUrl(name, env[name], ""),
      apiKey: null,
      standIn: own,
    };
  }
  const apiKey = isSet(env.ORS_API_KEY) ? (env.ORS_API_KEY as string).trim() : null;
  // It goes in a header, where anything else would only fail later.
  if (apiKey !== null && !/^[\x21-\x7e]+$/.test(apiKey)) fail("ORS_API_KEY", "is not an API key");
  return {
    provider: "openrouteservice",
    url: serviceUrl("ORS_URL", env.ORS_URL, DEFAULT_ORS_URL),
    apiKey,
    standIn: own,
  };
}

// A whole number in a range, or the default when unset.
function wholeIn(name: string, value: string | undefined, min: number, max: number, def: number): number {
  if (!isSet(value)) return def;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max)
    return fail(name, `must be a whole number from ${min} to ${max}`);
  return n;
}

export const GEOFENCE_MODES = ["on", "arrival", "off"] as const;
export type GeofenceMode = (typeof GEOFENCE_MODES)[number];

// Positions and the facility geofence (src/positions/). GEOFENCE: on fills
// arrivals and departures, arrival only arrivals, off neither.
// POSITION_RETENTION_DAYS 0 keeps positions for ever.
function positionsConfig(env: NodeJS.ProcessEnv) {
  const mode = isSet(env.GEOFENCE) ? (env.GEOFENCE as string) : "on";
  if (!(GEOFENCE_MODES as readonly string[]).includes(mode)) fail("GEOFENCE", "must be on, arrival or off");
  return {
    geofence: mode as GeofenceMode,
    geofenceRadiusMeters: wholeIn("GEOFENCE_RADIUS_METERS", env.GEOFENCE_RADIUS_METERS, 50, 5000, 400),
    geofenceDwellSeconds: wholeIn("GEOFENCE_DWELL_SECONDS", env.GEOFENCE_DWELL_SECONDS, 0, 3600, 120),
    retentionDays: wholeIn("POSITION_RETENTION_DAYS", env.POSITION_RETENTION_DAYS, 0, 36500, 180),
    // 0: every point is stored; no limit.
    minIntervalSeconds: wholeIn("POSITION_MIN_INTERVAL_SECONDS", env.POSITION_MIN_INTERVAL_SECONDS, 0, 60, 5),
    hourlyLimit: wholeIn("POSITION_HOURLY_LIMIT", env.POSITION_HOURLY_LIMIT, 0, 1_000_000, 20_000),
  };
}
export type PositionsConfig = ReturnType<typeof positionsConfig>;

export const DOCUMENT_STORES = ["fs", "s3"] as const;
export type DocumentStoreKind = (typeof DOCUMENT_STORES)[number];
const MIB = 1024 * 1024;

// Documents (src/documents/). DOCUMENT_STORE fs keeps files under
// DOCUMENT_STORE_PATH; s3 keeps them in an S3-compatible bucket, which every
// instance of a multi-instance deployment must share. Each S3 secret may be
// given in a file instead (S3_ACCESS_KEY_ID_FILE, S3_SECRET_ACCESS_KEY_FILE),
// read when the store is first used.
function documentsConfig(env: NodeJS.ProcessEnv) {
  const kind = isSet(env.DOCUMENT_STORE) ? (env.DOCUMENT_STORE as string) : "fs";
  if (!(DOCUMENT_STORES as readonly string[]).includes(kind)) fail("DOCUMENT_STORE", "must be fs or s3");
  const s3Names = [
    "S3_ENDPOINT",
    "S3_BUCKET",
    "S3_REGION",
    "S3_ACCESS_KEY_ID",
    "S3_ACCESS_KEY_ID_FILE",
    "S3_SECRET_ACCESS_KEY",
    "S3_SECRET_ACCESS_KEY_FILE",
    "S3_FORCE_PATH_STYLE",
  ] as const;
  let s3: {
    endpoint: string;
    bucket: string;
    region: string;
    accessKeyId: { value: string } | { file: string };
    secretAccessKey: { value: string } | { file: string };
    forcePathStyle: boolean;
  } | null = null;
  if (kind === "s3") {
    const secret = (name: "S3_ACCESS_KEY_ID" | "S3_SECRET_ACCESS_KEY") => {
      const file = pathSetting(env, `${name}_FILE`);
      const value = env[name];
      if (file && isSet(value)) fail(name, `set it or ${name}_FILE, not both`);
      if (file) return { file };
      if (!isSet(value)) return fail(name, `is needed with DOCUMENT_STORE=s3 (or set ${name}_FILE)`);
      return { value };
    };
    const bucket = env.S3_BUCKET;
    if (!isSet(bucket)) fail("S3_BUCKET", "is needed with DOCUMENT_STORE=s3");
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket as string))
      fail("S3_BUCKET", "is not a valid bucket name");
    if (!isSet(env.S3_ENDPOINT)) fail("S3_ENDPOINT", "is needed with DOCUMENT_STORE=s3");
    s3 = {
      endpoint: serviceUrl("S3_ENDPOINT", env.S3_ENDPOINT, ""),
      bucket: bucket as string,
      region: isSet(env.S3_REGION) ? (env.S3_REGION as string) : "us-east-1",
      accessKeyId: secret("S3_ACCESS_KEY_ID"),
      secretAccessKey: secret("S3_SECRET_ACCESS_KEY"),
      forcePathStyle: isSet(env.S3_FORCE_PATH_STYLE)
        ? onOff("S3_FORCE_PATH_STYLE", env.S3_FORCE_PATH_STYLE)
        : true,
    };
  } else {
    for (const name of s3Names) if (isSet(env[name])) fail(name, "is only read with DOCUMENT_STORE=s3");
  }
  return {
    store: kind as DocumentStoreKind,
    path: kind === "fs" ? (pathSetting(env, "DOCUMENT_STORE_PATH") ?? "./data/documents") : null,
    s3,
    maxBytes: wholeIn("DOCUMENT_MAX_MB", env.DOCUMENT_MAX_MB, 1, 200, 25) * MIB,
    linkTtlSeconds: wholeIn("DOCUMENT_LINK_TTL_SECONDS", env.DOCUMENT_LINK_TTL_SECONDS, 30, 3600, 300),
    // 0 keeps the access log for ever.
    accessLogRetentionDays: wholeIn(
      "DOCUMENT_ACCESS_LOG_RETENTION_DAYS",
      env.DOCUMENT_ACCESS_LOG_RETENTION_DAYS,
      0,
      36500,
      365,
    ),
  };
}
export type DocumentsConfig = ReturnType<typeof documentsConfig>;

// Modules (docs/operations/modules.md): the packages to load, and the key that
// encrypts their secret settings and connect credentials. Whether the key is
// needed depends on the modules, so boot checks that once they are loaded.
function modulesConfig(env: NodeJS.ProcessEnv) {
  const sources = list(env.OLLIE_MODULES ?? "");
  for (const source of sources) {
    if (CONTROL.test(source) || /\s/.test(source)) {
      fail("OLLIE_MODULES", "each entry must be a package name or an absolute path, with no spaces");
    }
  }
  if (new Set(sources).size !== sources.length) fail("OLLIE_MODULES", "lists an entry twice");
  let secretKey: Buffer | null = null;
  if (isSet(env.MODULES_SECRET_KEY)) {
    const raw = env.MODULES_SECRET_KEY as string;
    const decoded = Buffer.from(raw, "base64");
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || decoded.length !== 32) {
      fail(
        "MODULES_SECRET_KEY",
        "must be 32 random bytes in base64; generate one with `openssl rand -base64 32`",
      );
    }
    secretKey = decoded;
  }
  return { sources, secretKey };
}

export type ModulesConfig = ReturnType<typeof modulesConfig>;

export type Config = ReturnType<typeof loadConfig>;

// The browser push services a subscription's endpoint may name when
// PUSH_ALLOWED_HOSTS is not set: Google (FCM), Mozilla, Apple and Microsoft.
export const DEFAULT_PUSH_HOSTS = [
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "*.push.apple.com",
  "*.notify.windows.com",
] as const;

const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

function listOf(value: string | undefined): string[] {
  if (!isSet(value)) return [];
  return value
    .split(",")
    .map((v) => v.trim())
    .filter((v) => v !== "");
}

// An IPv4 or IPv6 network in CIDR form, as written.
const CIDR = /^([0-9.]+\/\d{1,2}|[0-9a-f:]+\/\d{1,3})$/i;

// Notifications and their delivery (src/notifications/, src/push/,
// src/webhooks/; docs/operations/notifications-and-webhooks.md).
function notificationsConfig(env: NodeJS.ProcessEnv) {
  const days = listOf(env.COMPLIANCE_NOTICE_DAYS);
  const noticeDays = days.length ? days.map((d) => Number(d)) : [30, 7, 0];
  if (noticeDays.some((d) => !Number.isInteger(d) || d < 0 || d > 365) || noticeDays.length > 10)
    fail("COMPLIANCE_NOTICE_DAYS", "must be up to 10 whole numbers from 0 to 365, comma separated");
  const hosts = isSet(env.PUSH_ALLOWED_HOSTS)
    ? listOf(env.PUSH_ALLOWED_HOSTS).map((h) => h.toLowerCase())
    : [...DEFAULT_PUSH_HOSTS];
  for (const h of hosts) if (!HOST_PATTERN.test(h)) fail("PUSH_ALLOWED_HOSTS", `${h} is not a host name`);
  const subject = isSet(env.VAPID_SUBJECT) ? env.VAPID_SUBJECT : null;
  if (subject !== null && !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(subject))
    fail("VAPID_SUBJECT", "must be a mailto: address or an https: URL");
  const cidrs = listOf(env.WEBHOOK_ALLOWED_CIDRS);
  for (const c of cidrs)
    if (!CIDR.test(c)) fail("WEBHOOK_ALLOWED_CIDRS", `${c} is not a network in CIDR form`);
  return {
    audienceTtlDays: wholeIn(
      "NOTIFICATION_AUDIENCE_TTL_DAYS",
      env.NOTIFICATION_AUDIENCE_TTL_DAYS,
      1,
      365,
      30,
    ),
    retentionDays: wholeIn("NOTIFICATION_RETENTION_DAYS", env.NOTIFICATION_RETENTION_DAYS, 0, 36500, 90),
    runningLateMinutes: wholeIn("RUNNING_LATE_NOTIFY_MINUTES", env.RUNNING_LATE_NOTIFY_MINUTES, 1, 1440, 30),
    complianceNoticeDays: [...new Set(noticeDays)].sort((a, b) => b - a),
    // Web Push is on exactly when a subject is set.
    vapidSubject: subject,
    pushAllowedHosts: hosts,
    webhooks: onOff("WEBHOOKS", env.WEBHOOKS),
    webhookAllowHttp: isSet(env.WEBHOOK_ALLOW_HTTP)
      ? onOff("WEBHOOK_ALLOW_HTTP", env.WEBHOOK_ALLOW_HTTP)
      : false,
    webhookAllowedCidrs: cidrs,
    webhookLogRetentionDays: wholeIn(
      "WEBHOOK_LOG_RETENTION_DAYS",
      env.WEBHOOK_LOG_RETENTION_DAYS,
      1,
      3650,
      30,
    ),
  };
}
export type NotificationsConfig = ReturnType<typeof notificationsConfig>;

export const EMAIL_PROVIDERS = ["off", "smtp", "log"] as const;
export type EmailProvider = (typeof EMAIL_PROVIDERS)[number];
export const SMTP_TLS_MODES = ["starttls", "implicit", "none"] as const;
export type SmtpTlsMode = (typeof SMTP_TLS_MODES)[number];

const EMAIL_ADDRESS = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;
export const isEmailAddress = (v: string) => v.length <= 254 && EMAIL_ADDRESS.test(v) && !CONTROL.test(v);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
export const isLoopbackHost = (host: string) => LOOPBACK_HOSTS.has(host.toLowerCase());

// Outbound email (src/email/, docs/operations/email-and-branding.md): the
// server's default transport. Each tenant may bring its own SMTP server
// (EMAIL_TENANT_SMTP, on by default); one without uses this.
function emailConfig(env: NodeJS.ProcessEnv) {
  const provider = (isSet(env.EMAIL_PROVIDER) ? env.EMAIL_PROVIDER : "off") as string;
  if (!(EMAIL_PROVIDERS as readonly string[]).includes(provider))
    fail("EMAIL_PROVIDER", "must be off, smtp or log");
  const smtpNames = [
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASSWORD",
    "SMTP_PASSWORD_FILE",
    "SMTP_TLS",
  ];
  let smtp: {
    host: string;
    port: number;
    tls: SmtpTlsMode;
    user: string | null;
    password: { value: string } | { file: string } | null;
  } | null = null;
  if (provider === "smtp") {
    const host = env.SMTP_HOST;
    if (!isSet(host) || CONTROL.test(host) || /\s/.test(host))
      fail("SMTP_HOST", "is needed with EMAIL_PROVIDER=smtp");
    const tls = (isSet(env.SMTP_TLS) ? env.SMTP_TLS : "starttls") as string;
    if (!(SMTP_TLS_MODES as readonly string[]).includes(tls))
      fail("SMTP_TLS", "must be starttls, implicit or none");
    if (tls === "none" && !isLoopbackHost(host as string))
      fail("SMTP_TLS", "none is allowed only to a loopback host (localhost, 127.0.0.1, ::1)");
    const port = wholeIn("SMTP_PORT", env.SMTP_PORT, 1, 65535, tls === "implicit" ? 465 : 587);
    const user = isSet(env.SMTP_USER) ? (env.SMTP_USER as string) : null;
    const file = pathSetting(env, "SMTP_PASSWORD_FILE");
    if (file && isSet(env.SMTP_PASSWORD)) fail("SMTP_PASSWORD", "set it or SMTP_PASSWORD_FILE, not both");
    const password = file
      ? { file }
      : isSet(env.SMTP_PASSWORD)
        ? { value: env.SMTP_PASSWORD as string }
        : null;
    if (password && !user) fail("SMTP_USER", "is needed when a password is set");
    smtp = { host: host as string, port, tls: tls as SmtpTlsMode, user, password };
  } else {
    for (const name of smtpNames) if (isSet(env[name])) fail(name, "is only read with EMAIL_PROVIDER=smtp");
  }
  const from = isSet(env.EMAIL_FROM) ? (env.EMAIL_FROM as string) : null;
  if (from !== null && !isEmailAddress(from)) fail("EMAIL_FROM", "must be a plain email address");
  if (provider !== "off" && from === null) fail("EMAIL_FROM", "is needed when EMAIL_PROVIDER is smtp or log");
  return {
    provider: provider as EmailProvider,
    smtp,
    from,
    tenantSmtp: isSet(env.EMAIL_TENANT_SMTP) ? onOff("EMAIL_TENANT_SMTP", env.EMAIL_TENANT_SMTP) : true,
    logRetentionDays: wholeIn("EMAIL_LOG_RETENTION_DAYS", env.EMAIL_LOG_RETENTION_DAYS, 1, 3650, 30),
  };
}
export type EmailConfig = ReturnType<typeof emailConfig>;

// Broker tracking links (src/tracking/, docs/operations/tracking.md): how long
// a link lasts. Both are tunables a tenant may override.
function trackingConfig(env: NodeJS.ProcessEnv) {
  return {
    expireAfterDeliveryDays: wholeIn(
      "TRACKING_EXPIRE_AFTER_DELIVERY_DAYS",
      env.TRACKING_EXPIRE_AFTER_DELIVERY_DAYS,
      0,
      90,
      7,
    ),
    maxDays: wholeIn("TRACKING_MAX_DAYS", env.TRACKING_MAX_DAYS, 1, 365, 60),
  };
}

// Maintenance (src/maintenance/, docs/operations/maintenance.md): how close a
// program service must be to count as due soon. All three are tunables a
// tenant may override.
function maintenanceConfig(env: NodeJS.ProcessEnv) {
  return {
    dueSoonDays: wholeIn("MAINTENANCE_DUE_SOON_DAYS", env.MAINTENANCE_DUE_SOON_DAYS, 0, 365, 14),
    dueSoonMiles: wholeIn("MAINTENANCE_DUE_SOON_MILES", env.MAINTENANCE_DUE_SOON_MILES, 0, 100_000, 1000),
    dueSoonEngineHours: wholeIn(
      "MAINTENANCE_DUE_SOON_ENGINE_HOURS",
      env.MAINTENANCE_DUE_SOON_ENGINE_HOURS,
      0,
      10_000,
      50,
    ),
  };
}

export const HOS_CYCLES = ["70_8", "60_7"] as const;
export type HosCycle = (typeof HOS_CYCLES)[number];
export const HOS_SPLIT_MODES = ["suggest", "off"] as const;
export type HosSplitMode = (typeof HOS_SPLIT_MODES)[number];
export const HOS_POSITION_MODES = ["on", "off"] as const;
export type HosPositionMode = (typeof HOS_POSITION_MODES)[number];

// Hours of service planning (src/hos/, docs/operations/hours-of-service.md):
// the carrier's 60/7 or 70/8 rule and what a trip plan assumes. All six are
// tunables a tenant may override.
function hosConfig(env: NodeJS.ProcessEnv) {
  const cycle = isSet(env.HOS_CYCLE) ? (env.HOS_CYCLE as string) : "70_8";
  if (!(HOS_CYCLES as readonly string[]).includes(cycle)) fail("HOS_CYCLE", "must be 70_8 or 60_7");
  const split = isSet(env.HOS_SPLIT_SLEEPER) ? (env.HOS_SPLIT_SLEEPER as string) : "suggest";
  if (!(HOS_SPLIT_MODES as readonly string[]).includes(split)) {
    fail("HOS_SPLIT_SLEEPER", "must be suggest or off");
  }
  const positions = isSet(env.HOS_FROM_POSITIONS) ? (env.HOS_FROM_POSITIONS as string) : "on";
  if (!(HOS_POSITION_MODES as readonly string[]).includes(positions)) {
    fail("HOS_FROM_POSITIONS", "must be on or off");
  }
  return {
    cycle: cycle as HosCycle,
    splitSleeper: split as HosSplitMode,
    fromPositions: positions as HosPositionMode,
    averageSpeedMph: wholeIn("HOS_AVERAGE_SPEED_MPH", env.HOS_AVERAGE_SPEED_MPH, 20, 75, 50),
    serviceMinutes: wholeIn("HOS_SERVICE_MINUTES", env.HOS_SERVICE_MINUTES, 0, 1440, 120),
    preTripMinutes: wholeIn("HOS_PRE_TRIP_MINUTES", env.HOS_PRE_TRIP_MINUTES, 0, 120, 15),
  };
}

// What needs attention (src/attention/, docs/operations/attention.md): when a
// trip has been quiet or held too long, and how early a load with no trip
// shows. All three are tunables a tenant may override.
function attentionConfig(env: NodeJS.ProcessEnv) {
  return {
    silentMinutes: wholeIn("ATTENTION_SILENT_MINUTES", env.ATTENTION_SILENT_MINUTES, 15, 1440, 240),
    freeMinutes: wholeIn("ATTENTION_FREE_MINUTES", env.ATTENTION_FREE_MINUTES, 0, 1440, 120),
    pickupHours: wholeIn("ATTENTION_PICKUP_HOURS", env.ATTENTION_PICKUP_HOURS, 1, 336, 48),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv) {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`Invalid configuration: ${first?.path.join(".")}: ${first?.message}`);
  }
  const e = parsed.data;
  // The audience of every access token, in either mode, so it is an origin
  // however it was set. It defaults to PUBLIC_BASE_URL.
  const apiResource = origin(
    "API_RESOURCE",
    isSet(env.API_RESOURCE) ? (env.API_RESOURCE as string) : e.PUBLIC_BASE_URL,
  );
  const oidc = issuerConfig(env, apiResource);
  const provisioning = oidc ? provisioningConfig(env) : null;
  // External mode refuses every IDP_* setting (issuerConfig).
  const idp = oidc ? null : idpConfig(env, e.PUBLIC_BASE_URL, e.RP_ID, e.OIDC_SCOPE_PREFIX);
  return {
    databaseUrl: e.DATABASE_URL,
    databaseWaitSeconds: databaseWaitSeconds(env),
    authSecret: e.AUTH_SECRET,
    publicBaseUrl: e.PUBLIC_BASE_URL,
    rpId: e.RP_ID,
    port: e.PORT,
    // Empty: no CORS headers.
    corsOrigins: corsOrigins(env.CORS_ORIGINS),
    // Null: this server has no such place.
    accountUrl: accountUrl(env.ACCOUNT_URL),
    // Null: no demos for visitors.
    demoVisitors: demoVisitorsConfig(env),
    // Null: this server doesn't know where the app is.
    officeAppUrl: appUrl("OFFICE_APP_URL", env.OFFICE_APP_URL),
    driverAppUrl: appUrl("DRIVER_APP_URL", env.DRIVER_APP_URL),
    authLocalSignIn: e.AUTH_LOCAL_SIGNIN,
    scopePrefix: e.OIDC_SCOPE_PREFIX,
    apiResource,
    // Set: external mode, and this is the one trusted issuer. Null: built-in mode.
    oidc,
    // Set exactly when oidc is.
    provisioning,
    // Built-in mode only: the built-in identity provider. Null exactly when oidc is set.
    idp,
    // Both modes: device credentials do not depend on the identity provider.
    deviceCredentialMinutes: deviceCredentialMinutes(env),
    // The proxies whose X-Forwarded-For is believed (src/core/http/clientAddress.ts).
    // Empty: the socket peer is the client.
    trustedProxies: trustedProxies(env.TRUSTED_PROXIES),
    // What those proxies send to prove themselves, or null.
    trustedProxySecret: trustedProxySecret(env.TRUSTED_PROXY_SECRET),
    // Both modes. In external mode it governs device unlock alone.
    rateLimit: rateLimit(env.RATE_LIMIT),
    rateLimitStore: rateLimitStore(env.RATE_LIMIT_STORE),
    // The background job runner (src/jobs/runner.ts). JOBS=off leaves this
    // instance's runner stopped: jobs wait for an instance that runs one.
    jobs: onOff("JOBS", env.JOBS),
    // How many delivery jobs (push, webhooks) this instance runs at once. The
    // geocode, routing and default lanes run one each.
    jobDeliveryConcurrency: wholeIn("JOBS_DELIVERY_CONCURRENCY", env.JOBS_DELIVERY_CONCURRENCY, 1, 64, 8),
    // Open event and notification streams one principal may hold on this
    // instance (src/events/sse.ts); one more ends the oldest.
    streamsPerPrincipal: wholeIn("STREAMS_PER_PRINCIPAL", env.STREAMS_PER_PRINCIPAL, 1, 100, 20),
    // Lists (src/http/listLimits.ts): how long one query may run, 0 for no
    // limit, and how many one company reads at once on this instance.
    lists: {
      timeoutMs: wholeIn("LIST_TIMEOUT_SECONDS", env.LIST_TIMEOUT_SECONDS, 0, 600, 10) * 1000,
      atOnce: wholeIn("LISTS_AT_ONCE", env.LISTS_AT_ONCE, 1, 100, 4),
    },
    geocoding: geocodingConfig(env),
    routing: routingConfig(env),
    miles: milesConfig(env),
    positions: positionsConfig(env),
    documents: documentsConfig(env),
    notifications: notificationsConfig(env),
    email: emailConfig(env),
    // Whether a company may have a theme of its own (docs/design/company-themes.md).
    companyThemes: onOff("COMPANY_THEMES", env.COMPANY_THEMES),
    tracking: trackingConfig(env),
    maintenance: maintenanceConfig(env),
    hos: hosConfig(env),
    attention: attentionConfig(env),
    modules: modulesConfig(env),
  };
}
