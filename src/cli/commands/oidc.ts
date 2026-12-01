import { decodeJwt } from "jose";
import { findPrincipalBySubject } from "../../core/auth/directory.js";
import {
  FETCH_TIMEOUT_MS,
  FetchFailed,
  fetchDiscovery,
  fetchJson,
  type InvalidTokenReason,
  MAX_KEYS,
  MAX_TOKEN_LENGTH,
  remoteIssuerVerifier,
  usableKey,
} from "../../core/auth/issuer.js";
import { issuerUrlProblem, jwksUrlProblem } from "../../core/auth/issuerConfig.js";
import { fromWire, toWire } from "../../core/auth/prefix.js";
import { previewProvisioning } from "../../core/auth/provisioning.js";
import { failed, refused, usage } from "../errors.js";
import { list } from "../output.js";
import type { Command } from "../runner.js";
import { readInput } from "./issuers.js";

// The verifier's checks in the order it runs them, with the refusals each can give.
const CHECKS: ReadonlyArray<[string, readonly InvalidTokenReason[]]> = [
  ["size", ["token too large"]],
  ["format", ["malformed token"]],
  ["issuer", ["wrong issuer"]],
  ["algorithm", ["algorithm not allowed"]],
  ["key id", ["missing key id"]],
  ["signing key", ["unknown signing key"]],
  ["signature", ["invalid signature"]],
  [
    "claims (exp, nbf, iat, aud)",
    [
      "token expired",
      "token not yet valid",
      "token issued in the future",
      "wrong audience",
      "missing required claim",
      "invalid claims",
    ],
  ],
  ["type", ["token type not accepted"]],
  ["subject", ["missing subject"]],
  ["client", ["missing client", "client mismatch"]],
  ["scope claim", ["no scope claim", "malformed scope claim"]],
  ["client allow-list", ["client not allowed"]],
];

type Check = { name: string; result: "ok" | "failed" | "not reached"; reason?: string };

function checksFor(reason: InvalidTokenReason | null): Check[] {
  const failedAt = reason === null ? -1 : CHECKS.findIndex(([, reasons]) => reasons.includes(reason));
  if (reason !== null && failedAt === -1) {
    // The verifier failed closed somewhere it did not name.
    return [{ name: "token", result: "failed", reason }];
  }
  return CHECKS.map(([name], at): Check => {
    if (reason === null || at < failedAt) return { name, result: "ok" };
    if (at === failedAt) return { name, result: "failed", reason: reason ?? undefined };
    return { name, result: "not reached" };
  });
}

// The shape of a compact JWS typed where a file name belongs. It is never repeated.
const looksLikeToken = (value: string) =>
  value.startsWith("eyJ") || /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/.test(value);

// The claims, unverified when the token was refused. A JSON value per line.
function claimLines(claims: Record<string, unknown> | null): string[] {
  if (!claims) return ["claims: (not readable)"];
  return ["claims:", ...Object.entries(claims).map(([name, value]) => `  ${name}: ${JSON.stringify(value)}`)];
}

const verify: Command = {
  name: "oidc verify",
  synopsis: "<token-file|->",
  summary:
    "Run an access token through the real verifier, as a dry run: each check, the claims, the effective " +
    "scopes and the principal it maps to. Nothing is written. The token comes from a file or stdin (-), " +
    "never an argument. External mode only.",
  args: [1, 1],
  prepare(input, { config, io }) {
    const source = input.positionals[0] ?? "";
    if (looksLikeToken(source)) {
      throw usage("pass the token in a file, or on stdin with -, never as an argument");
    }
    const oidc = config.oidc;
    const settings = config.provisioning;
    if (!oidc || !settings) {
      throw refused("builtin-mode", "oidc verify needs OIDC_ISSUER: built-in mode trusts no external issuer");
    }
    return async ({ db }) => {
      const token = (await readInput(io, source, MAX_TOKEN_LENGTH * 2, "token")).trim();
      const notes: string[] = [];
      const verifier = remoteIssuerVerifier(oidc, {
        scopePrefix: config.scopePrefix,
        log: (message) => notes.push(message),
      });
      const result = await verifier.verify(token);
      if (!result.ok && result.error === "unavailable") {
        throw failed(`the issuer's keys are unavailable${notes.length ? `: ${notes.join("; ")}` : ""}`);
      }
      let claims: Record<string, unknown> | null = null;
      try {
        claims = decodeJwt(token) as Record<string, unknown>;
      } catch {
        claims = null;
      }
      const checks = checksFor(result.ok ? null : result.reason);
      const checkLines = [
        "checks:",
        ...checks.map((c) => `  ${c.name}: ${c.result}${c.reason ? ` (${c.reason})` : ""}`),
      ];
      if (!result.ok) {
        return {
          data: { valid: false, reason: result.reason, checks, claims },
          text: [...checkLines, ...claimLines(claims)],
          refused: { reason: "invalid_token", message: `the token is refused: ${result.reason}` },
        };
      }
      const verified = result.token;
      const scopes = verified.scopes.map((scope) => toWire(scope, config.scopePrefix));
      const row = await findPrincipalBySubject(db, oidc.issuer, verified.subject);
      const mapped = row && row.kind !== "device" ? row : undefined;
      const label = verified.subject === verified.clientId ? "service" : "user";
      const principal = mapped
        ? { id: mapped.id, status: mapped.status, kind: mapped.kind, displayName: mapped.displayName }
        : null;
      const preview = mapped ? null : await previewProvisioning(db, oidc.issuer, settings, verified);
      const provisioning = preview ? { mode: settings.mode, ...preview } : null;
      return {
        data: { valid: true, checks, claims, scopes, label, principal, provisioning },
        text: [
          ...checkLines,
          ...claimLines(claims),
          `scopes: ${list(scopes)}`,
          `label: ${label}`,
          mapped
            ? `principal: ${mapped.id} (${mapped.status}) ${mapped.displayName}`
            : `principal: none; with OIDC_PROVISIONING=${settings.mode}: ${preview?.outcome}${
                preview?.linkTo ? ` ${preview.linkTo}` : ""
              }`,
        ],
      };
    };
  },
};

const check: Command = {
  name: "oidc check",
  synopsis: "[--issuer I]",
  summary:
    "Fetch an issuer's discovery document and keys under the verifier's rules, confirm its issuer, and " +
    "list its key algorithms and scopes_supported. --issuer defaults to OIDC_ISSUER.",
  options: { issuer: { type: "string" } },
  prepare(input, { config }) {
    const issuer = input.string("issuer") ?? config.oidc?.issuer;
    if (issuer === undefined) throw usage("--issuer is required when OIDC_ISSUER is not set");
    if (issuerUrlProblem(issuer) !== null) {
      throw usage("--issuer must be an https URL, or http on a loopback host, with no query or fragment");
    }
    const override = config.oidc?.issuer === issuer ? config.oidc.jwksUri : null;
    return async () => {
      const fail = (err: unknown): never => {
        throw failed(err instanceof FetchFailed ? err.message : "the issuer could not be checked");
      };
      const meta = await fetchDiscovery(fetch, issuer, FETCH_TIMEOUT_MS).catch(fail);
      const jwksUri = override ?? meta.jwks_uri;
      if (typeof jwksUri !== "string" || jwksUrlProblem(jwksUri, issuer) !== null) {
        throw failed("discovery: jwks_uri is missing or not https");
      }
      const doc = await fetchJson(fetch, jwksUri, FETCH_TIMEOUT_MS).catch((err: unknown) =>
        fail(err instanceof FetchFailed ? new FetchFailed(`jwks: ${err.message}`) : err),
      );
      const keys = (doc as { keys?: unknown } | null)?.keys;
      if (!Array.isArray(keys)) throw failed("jwks: no keys array");
      if (keys.length > MAX_KEYS) throw failed("jwks: too many keys");
      const usable = keys.filter(usableKey);
      if (!usable.length) throw failed("jwks: no usable signing key");
      const algorithms = [
        ...new Set(usable.map((k) => (typeof k.alg === "string" ? k.alg : `${k.kty} (no alg)`))),
      ];
      const supported = Array.isArray(meta.scopes_supported)
        ? meta.scopes_supported.filter((s): s is string => typeof s === "string")
        : null;
      const catalogScopes = (supported ?? []).filter((s) => fromWire(s, config.scopePrefix) !== null);
      const userinfo = meta.userinfo_endpoint;
      const userinfoEndpoint =
        typeof userinfo === "string" && jwksUrlProblem(userinfo, issuer) === null ? userinfo : null;
      const accepted = config.oidc?.algorithms ?? null;
      const unaccepted = accepted
        ? algorithms.filter((a) => !(accepted as readonly string[]).includes(a))
        : [];
      return {
        data: {
          issuer,
          issuerMatches: true,
          jwksUri,
          keys: usable.length,
          algorithms,
          scopesSupported: supported,
          catalogScopes,
          userinfoEndpoint,
        },
        text: [
          `issuer: ${issuer} (discovery matches)`,
          `keys: ${usable.length} usable at ${jwksUri}`,
          `algorithms: ${list(algorithms)}`,
          `scopes_supported: ${supported ? list(supported) : "(not published)"}`,
          `catalog scopes offered: ${list(catalogScopes)}`,
          `userinfo: ${userinfoEndpoint ?? "(none usable)"}`,
        ],
        warnings: unaccepted.length
          ? [`keys use algorithms OIDC_ALGORITHMS does not accept: ${unaccepted.join(", ")}`]
          : [],
      };
    };
  },
};

export const oidcCommands: readonly Command[] = [verify, check];
