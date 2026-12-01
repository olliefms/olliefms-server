import { createReadStream } from "node:fs";
import type { Config } from "../../config.js";
import { BUILTIN_ISSUER } from "../../core/auth/directory.js";
import { issuerUrlProblem } from "../../core/auth/issuerConfig.js";
import { DEVICE_ISSUER, SENTINEL_ISSUERS, UNLINKED_ISSUER } from "../../core/auth/provisioning.js";
import { CliError, errorChain, failed, usage } from "../errors.js";
import type { CliIo } from "../runner.js";
import { UUID_RE } from "./args.js";

// Issuers as the CLI reads and shows them. A principal stores the configured
// issuer's URL exactly, or a marker: builtin (a built-in account), device or
// unlinked. A marker is never accepted as an argument, and builtin is never
// printed: the built-in issuer's URL is shown in its place.

// The built-in issuer's URL. A later item makes it IDP_ISSUER.
export const builtinIssuerUrl = (config: Config) => `${config.publicBaseUrl}/idp`;

// The issuer a token must carry to match a principal now, as stored.
export const configuredIssuer = (config: Config) => config.oidc?.issuer ?? BUILTIN_ISSUER;

// What JSON output shows: a URL, or null for unlinked and device principals.
export function shownIssuer(stored: string, config: Config): string | null {
  if (stored === BUILTIN_ISSUER) return builtinIssuerUrl(config);
  if (stored === UNLINKED_ISSUER || stored === DEVICE_ISSUER) return null;
  return stored;
}

// What a table shows.
export function issuerLabel(stored: string, config: Config): string {
  if (stored === UNLINKED_ISSUER) return "(unlinked)";
  if (stored === DEVICE_ISSUER) return "(device)";
  return shownIssuer(stored, config) ?? "-";
}

export type IssuerArg = { stored: string; warnings: string[] };

// An --issuer value: the configured issuer, the built-in issuer's URL (stored
// as builtin), or another https (or loopback http) issuer, with a warning.
export function issuerArg(value: string | undefined, config: Config): IssuerArg {
  if (value === undefined) throw usage("--issuer is required");
  if ((SENTINEL_ISSUERS as readonly string[]).includes(value)) {
    throw usage("--issuer takes an issuer URL; builtin, device and unlinked are markers, not issuers");
  }
  if (config.oidc && value === config.oidc.issuer) return { stored: value, warnings: [] };
  if (value === builtinIssuerUrl(config)) {
    return {
      stored: BUILTIN_ISSUER,
      warnings: config.oidc ? ["built-in principals match no token while OIDC_ISSUER is set"] : [],
    };
  }
  if (issuerUrlProblem(value) !== null) {
    throw usage("--issuer must be an https URL, or http on a loopback host, with no query or fragment");
  }
  return {
    stored: value,
    warnings: [`${value} is not the configured issuer: its principals match no token until it is`],
  };
}

export const MAX_SUBJECT_LENGTH = 1024;
const CONTROL = /[\p{Cc}‪-‮⁦-⁩]/u;

// A subject, kept as typed: an issuer's sub is compared exactly. A built-in
// subject is a user id, in its stored (lowercase) form.
export function subjectArg(value: string | undefined, issuer: string, name = "--subject"): string {
  if (value === undefined) throw usage(`${name} is required`);
  if (value === "" || value.length > MAX_SUBJECT_LENGTH || CONTROL.test(value)) {
    throw usage(`${name} must be 1 to ${MAX_SUBJECT_LENGTH} characters with no control characters`);
  }
  if (issuer === BUILTIN_ISSUER) {
    if (!UUID_RE.test(value)) throw usage(`a built-in ${name} is a user id`);
    return value.toLowerCase();
  }
  return value;
}

export function principalRef(value: string | undefined): string {
  if (value === undefined || !UUID_RE.test(value)) throw usage("<principal> must be a principal id");
  return value.toLowerCase();
}

// Reads a file, or stdin for -, up to a limit. The path is not repeated in an
// error: it may be a secret typed in the wrong place.
export async function readInput(io: CliIo, path: string, maxBytes: number, what: string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    const stream: AsyncIterable<Buffer | string> = path === "-" ? io.stdin : createReadStream(path);
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) throw usage(`the ${what} is longer than ${maxBytes} bytes`);
      chunks.push(bytes);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    const code = errorChain(err)[0]?.code;
    throw failed(`cannot read the ${what}${typeof code === "string" ? ` (${code})` : ""}`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw usage(`the ${what} is not valid UTF-8`);
  }
}
