// A per-network rate limiter (docs/design/rate-limiter.md), in memory, per
// process: a token bucket per (class, key), refilled continuously at tokens per
// window, starting full at the burst. The key is the client network
// (src/core/http/clientAddress.ts, requestClientNetwork); a request with none
// usable (loopback, or no socket) is counted under one shared key, so all such
// callers share one bucket per class. Bounded: at most maxKeys buckets across
// every class, the least recently used dropped first; an evicted bucket comes
// back full, so eviction only ever helps its owner. A restart resets every
// bucket, and N instances allow N times every limit; both are accepted where
// RATE_LIMIT_STORE=memory. RATE_LIMIT_STORE=postgres shares the buckets
// (src/core/http/pgLimiter.ts). Either way a bucket's key starts with the
// tenant, so one fleet's limits never refuse another's users.
//
// Applied only by src/app.ts: mountRateLimits, to the routes the core and the
// built-in identity provider declare, and mountWriteLimit, to every write a
// signed-in caller makes, keyed by the caller. src/idp never imports this file.

const MINUTE = 60_000;
const HOUR = 3600_000;

export const LIMITS = {
  // The token and revoke endpoints.
  token: { tokens: 60, windowMs: MINUTE, burst: 20 },
  // The same endpoints' invalid_client and invalid_grant answers: checked
  // before a request, charged after a failure.
  "token-failure": { tokens: 20, windowMs: MINUTE, burst: 10 },
  // Authorize and the sign-in and consent pages.
  authorize: { tokens: 60, windowMs: MINUTE, burst: 30 },
  // POST /idp/sign-in, password and passkey alike.
  "sign-in": { tokens: 20, windowMs: MINUTE, burst: 10 },
  passkey: { tokens: 20, windowMs: MINUTE, burst: 10 },
  // The one-time reset and enrol links' posts.
  reset: { tokens: 20, windowMs: MINUTE, burst: 10 },
  // Device unlock, a core route in both modes.
  unlock: { tokens: 60, windowMs: MINUTE, burst: 30 },
  // Redeeming a one-time pairing code, which a person may type: few tries.
  pair: { tokens: 10, windowMs: MINUTE, burst: 10 },
  // The public tracking page and its JSON (src/tracking/routes.ts).
  tracking: { tokens: 60, windowMs: MINUTE, burst: 30 },
  // Their unknown, revoked and expired links: checked before, charged after.
  "tracking-failure": { tokens: 30, windowMs: MINUTE, burst: 10 },
  // Signing up for a load's updates on its page: each may send a confirmation
  // email or queue a webhook check.
  "tracking-signup": { tokens: 10, windowMs: HOUR, burst: 5 },
  // Dynamic client registration.
  register: { tokens: 5, windowMs: HOUR, burst: 2 },
  // Every write to /v1 by a signed-in caller, keyed by who they are, not their
  // network: a person or a truck device, and a service account.
  write: { tokens: 300, windowMs: MINUTE, burst: 150 },
  // The same in a demo company, whose code strangers hold (src/demo/codes.ts).
  "write-demo": { tokens: 30, windowMs: MINUTE, burst: 60 },
  // And its reads, which no other company's callers are limited in.
  "read-demo": { tokens: 120, windowMs: MINUTE, burst: 120 },
  // A demo made for one visitor (src/demo/visitors.ts): what a person clicking
  // about needs, each caller, and all its callers' writes together, so that one
  // left to a script fills no database.
  "write-visitor": { tokens: 60, windowMs: MINUTE, burst: 60 },
  "read-visitor": { tokens: 600, windowMs: MINUTE, burst: 600 },
  // All its callers' reads, since each tablet they pair is another caller.
  "read-visitor-company": { tokens: 1500, windowMs: MINUTE, burst: 1500 },
  "write-visitor-company": { tokens: 1200, windowMs: HOUR, burst: 600 },
  // Starting one, per network.
  "demo-start": { tokens: 12, windowMs: HOUR, burst: 8 },
  "write-service": { tokens: 1200, windowMs: MINUTE, burst: 600 },
} as const satisfies Record<string, { tokens: number; windowMs: number; burst: number }>;

export type LimitClass = keyof typeof LIMITS;

export const SHARED_KEY = "(no client network)";
const DEFAULT_MAX_KEYS = 50_000;

// A bucket's key: the tenant, then the client network (or SHARED_KEY), or for
// the write classes the caller's principal id.
export function bucketKey(tenant: string | undefined, network: string | null): string {
  return `${tenant ?? "-"} ${network ?? SHARED_KEY}`;
}

export type Taken = { ok: true } | { ok: false; retryAfterSeconds: number };

// What mountRateLimits (src/app.ts) needs of a limiter: this file's, in
// memory, or the shared one in Postgres (src/core/http/pgLimiter.ts).
export type Limiter = {
  take(limitClass: LimitClass, key: string | null): Taken | Promise<Taken>;
  peek(limitClass: LimitClass, key: string | null): Taken | Promise<Taken>;
};

// A refusal for a bucket holding this many tokens: the whole seconds until it
// holds one.
export function refusalFor(limitClass: LimitClass, tokens: number): Taken {
  const { tokens: rate, windowMs } = LIMITS[limitClass];
  // Whole milliseconds first, less floating-point noise, so a wait of
  // exactly 20 s is not reported as 21.
  const ms = Math.ceil(((1 - tokens) * windowMs) / rate - 1e-6);
  return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil(ms / 1000)) };
}

type Bucket = { tokens: number; at: number };

export class RateLimiter implements Limiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  // now defaults to a monotonic clock: process-local like the buckets, and
  // never stepped by NTP.
  constructor(options: { now?: () => number; maxKeys?: number } = {}) {
    this.now = options.now ?? (() => performance.now());
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  }

  get size(): number {
    return this.buckets.size;
  }

  // The bucket's tokens now, without writing anything.
  private level(limitClass: LimitClass, id: string, now: number): number {
    const { tokens: rate, windowMs, burst } = LIMITS[limitClass];
    const held = this.buckets.get(id);
    if (!held) return burst;
    // A clock stepped back adds nothing.
    const elapsed = Math.max(0, now - held.at);
    return Math.min(burst, held.tokens + (elapsed * rate) / windowMs);
  }

  private refusal(limitClass: LimitClass, tokens: number): Taken {
    return refusalFor(limitClass, tokens);
  }

  // One request of the class from the key: allowed, consuming a token, or
  // refused with the whole seconds until the next token.
  take(limitClass: LimitClass, key: string | null): Taken {
    const id = `${limitClass} ${key ?? SHARED_KEY}`;
    const now = this.now();
    const tokens = this.level(limitClass, id, now);
    // Most recently used last.
    this.buckets.delete(id);
    if (tokens < 1) {
      this.buckets.set(id, { tokens, at: now });
      return this.refusal(limitClass, tokens);
    }
    this.buckets.set(id, { tokens: tokens - 1, at: now });
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return { ok: true };
  }

  // What take would say, spending nothing: no token, no new entry, and the
  // least-recently-used order unchanged.
  peek(limitClass: LimitClass, key: string | null): Taken {
    const tokens = this.level(limitClass, `${limitClass} ${key ?? SHARED_KEY}`, this.now());
    return tokens < 1 ? this.refusal(limitClass, tokens) : { ok: true };
  }
}

// No line per refusal, which a flood would turn into a line per request: one
// per class per process, on its first refusal, so an operator learns when
// legitimate users reach a limit. Tests replace the sink, which also forgets
// what was logged.
let warn: (message: string) => void = (message) => console.warn(message);
const refused = new Set<LimitClass>();
export function setRefusalWarner(next: ((message: string) => void) | undefined): void {
  warn = next ?? ((message) => console.warn(message));
  refused.clear();
}
export function noteRefusal(limitClass: LimitClass): void {
  if (refused.has(limitClass)) return;
  refused.add(limitClass);
  warn(`rate limit: first refusal in class ${limitClass}; later ones are not logged`);
}
