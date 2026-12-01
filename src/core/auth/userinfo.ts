import { FETCH_TIMEOUT_MS, FetchFailed, fetchDiscovery, fetchJson, JWKS_FRESH_MS } from "./issuer.js";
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
  // Nothing to use: a 4xx, a redirect, a sub that is not the token's, a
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

type Endpoint = { url: string | null; at: number };

// The endpoint comes from the discovery document, under the rule jwks_uri
// follows (https, or http on loopback for a loopback http issuer), and is kept
// for five minutes. A call never follows a redirect, takes at most 10 seconds,
// reads at most 16 KiB, and accepts only application/json. One call runs per
// subject at a time; a second lookup for the same subject joins it.
export class RemoteUserinfo implements UserinfoSource {
  private endpoint: Endpoint | null = null;
  private discovering: Promise<Endpoint | "unavailable"> | null = null;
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
    const running = this.inflight.get(subject);
    if (running) return running;
    const call = this.call(accessToken, subject)
      .catch((): UserinfoResult => {
        this.safeLog("userinfo: unexpected error");
        return { kind: "none" };
      })
      .finally(() => {
        this.inflight.delete(subject);
      });
    this.inflight.set(subject, call);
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

  private async findEndpoint(): Promise<Endpoint | "unavailable"> {
    const known = this.endpoint;
    if (known && this.now() - known.at < JWKS_FRESH_MS) return known;
    if (!this.discovering) {
      this.discovering = this.discover().finally(() => {
        this.discovering = null;
      });
    }
    return this.discovering;
  }

  private async discover(): Promise<Endpoint | "unavailable"> {
    const { issuer } = this.options;
    let meta: Record<string, unknown>;
    try {
      meta = await fetchDiscovery(this.fetchFn, issuer, this.timeoutMs);
    } catch (err) {
      const failed = err instanceof FetchFailed ? err : new FetchFailed("discovery: failed");
      this.safeLog(`userinfo ${failed.message}`);
      return failed.transient ? "unavailable" : { url: null, at: Number.NEGATIVE_INFINITY };
    }
    const uri = meta.userinfo_endpoint;
    let url: string | null = null;
    if (uri !== undefined) {
      if (typeof uri === "string" && jwksUrlProblem(uri, issuer) === null) url = uri;
      else this.safeLog("userinfo discovery: userinfo_endpoint is not https");
    }
    const endpoint = { url, at: this.now() };
    this.endpoint = endpoint;
    return endpoint;
  }
}
