import { createHash } from "node:crypto";
import {
  FETCH_FAILURE_BACKOFF_MS,
  FETCH_TIMEOUT_MS,
  FetchFailed,
  fetchDiscovery,
  fetchJson,
  JWKS_FRESH_MS,
} from "./issuer.js";
import { jwksUrlProblem } from "./issuerConfig.js";

// The provider's userinfo endpoint, read for profile data only: an email to
// link by, and display fields. Nothing it returns is ever a permission: roles,
// scope and every other member are ignored. Provisioning calls it, only for a
// subject with no principal, after the token has been verified in full.

export const MAX_USERINFO_BYTES = 16 * 1024;

// Members as the endpoint returned them, unchecked. The caller checks each type.
export type UserinfoProfile = {
  email: unknown;
  emailVerified: unknown;
  preferredUsername: unknown;
  name: unknown;
};

export type UserinfoResult =
  | { kind: "profile"; profile: UserinfoProfile }
  // The endpoint answered 401 or 403: the provider will not describe the user
  // to this token (one without the openid scope, say). Another token may do.
  | { kind: "refused" }
  // Nothing to use: any other 4xx, a redirect, a sub that is not the token's, a
  // document that is not a JSON object, or a provider with no endpoint.
  | { kind: "none" }
  // No answer in time, a network error, or a 5xx, at the endpoint or its
  // discovery document. It may pass on its own.
  | { kind: "unavailable" };

export interface UserinfoSource {
  // accessToken is sent as the Bearer credential and never logged.
  lookup(accessToken: string, subject: string): Promise<UserinfoResult>;
}

export type RemoteUserinfoOptions = {
  issuer: string;
  fetch?: typeof fetch;
  // Milliseconds since the epoch.
  now?: () => number;
  timeoutMs?: number;
  // Receives a fixed message. Never a token, a subject or an address.
  log?: (message: string) => void;
};

// What discovery said: the endpoint, null for none that may be used, or that it
// did not answer.
type Endpoint = { url: string | null } | "unavailable";

// The endpoint comes from the discovery document, under the rule jwks_uri
// follows (https, or http on loopback for a loopback http issuer), and is kept
// for five minutes. A discovery that failed, or named an endpoint that may not
// be used, is kept for 10 seconds. A call never follows a redirect, takes at
// most 10 seconds, reads at most 16 KiB, and accepts only application/json. One
// call runs per subject and token at a time; a second lookup with both the same
// joins it. One token's answer is never given for another.
export class RemoteUserinfo implements UserinfoSource {
  private kept: { endpoint: Endpoint; until: number } | null = null;
  private discovering: Promise<Endpoint> | null = null;
  private readonly inflight = new Map<string, Promise<UserinfoResult>>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: RemoteUserinfoOptions) {
    this.fetchFn = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
    this.log = options.log ?? ((message) => console.error(message));
  }

  lookup(accessToken: string, subject: string): Promise<UserinfoResult> {
    // The token's hash, so the map holds no credential.
    const key = JSON.stringify([subject, createHash("sha256").update(accessToken).digest("base64url")]);
    const running = this.inflight.get(key);
    if (running) return running;
    const call = this.call(accessToken, subject)
      .catch((): UserinfoResult => {
        this.safeLog("userinfo: unexpected error");
        return { kind: "none" };
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, call);
    return call;
  }

  private safeLog(message: string) {
    try {
      this.log(message);
    } catch {
      // A failing log must not fail the lookup.
    }
  }

  private async call(accessToken: string, subject: string): Promise<UserinfoResult> {
    const endpoint = await this.findEndpoint();
    if (endpoint === "unavailable") return { kind: "unavailable" };
    if (endpoint.url === null) return { kind: "none" };
    let doc: unknown;
    try {
      doc = await fetchJson(this.fetchFn, endpoint.url, this.timeoutMs, {
        maxBytes: MAX_USERINFO_BYTES,
        headers: { authorization: `Bearer ${accessToken}` },
        requireJsonType: true,
      });
    } catch (err) {
      const failed = err instanceof FetchFailed ? err : new FetchFailed("failed");
      this.safeLog(`userinfo: ${failed.message}`);
      if (failed.status === 401 || failed.status === 403) return { kind: "refused" };
      return failed.transient ? { kind: "unavailable" } : { kind: "none" };
    }
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      this.safeLog("userinfo: not a JSON object");
      return { kind: "none" };
    }
    const claims = doc as Record<string, unknown>;
    if (typeof claims.sub !== "string" || claims.sub !== subject) {
      this.safeLog("userinfo: sub does not match the token");
      return { kind: "none" };
    }
    return {
      kind: "profile",
      profile: {
        email: claims.email,
        emailVerified: claims.email_verified,
        preferredUsername: claims.preferred_username,
        name: claims.name,
      },
    };
  }

  private async findEndpoint(): Promise<Endpoint> {
    if (this.kept && this.now() < this.kept.until) return this.kept.endpoint;
    if (!this.discovering) {
      this.discovering = this.discover().finally(() => {
        this.discovering = null;
      });
    }
    return this.discovering;
  }

  private async discover(): Promise<Endpoint> {
    const { issuer } = this.options;
    let meta: Record<string, unknown>;
    try {
      meta = await fetchDiscovery(this.fetchFn, issuer, this.timeoutMs);
    } catch (err) {
      const failed = err instanceof FetchFailed ? err : new FetchFailed("discovery: failed");
      this.safeLog(`userinfo ${failed.message}`);
      return this.keep(failed.transient ? "unavailable" : { url: null }, FETCH_FAILURE_BACKOFF_MS);
    }
    const uri = meta.userinfo_endpoint;
    // A provider with no endpoint is a good answer.
    if (uri === undefined) return this.keep({ url: null }, JWKS_FRESH_MS);
    if (typeof uri === "string" && jwksUrlProblem(uri, issuer) === null) {
      return this.keep({ url: uri }, JWKS_FRESH_MS);
    }
    this.safeLog("userinfo discovery: userinfo_endpoint is not https");
    return this.keep({ url: null }, FETCH_FAILURE_BACKOFF_MS);
  }

  private keep(endpoint: Endpoint, forMs: number): Endpoint {
    this.kept = { endpoint, until: this.now() + forMs };
    return endpoint;
  }
}
