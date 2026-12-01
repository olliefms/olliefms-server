// A per-network rate limiter (docs/design/rate-limiter.md), in memory, per
// process: a token bucket per (class, key), refilled continuously, starting
// full. The key is the client network (src/core/http/clientAddress.ts,
// requestClientNetwork); a request with none usable (loopback, or no socket)
// is counted under one shared key, so all such callers share one bucket.
// Bounded: at most maxKeys buckets, the least recently used dropped first. A
// restart resets every bucket; that is accepted. Only the register class
// (dynamic client registration) is wired; the others in the design are not
// built yet.

export const LIMITS = {
  register: { perHour: 5, burst: 2 },
} as const satisfies Record<string, { perHour: number; burst: number }>;

export type LimitClass = keyof typeof LIMITS;

export const SHARED_KEY = "(no client network)";
const DEFAULT_MAX_KEYS = 10_000;
const HOUR_MS = 3600_000;

export type Taken = { ok: true } | { ok: false; retryAfterSeconds: number };

type Bucket = { tokens: number; at: number };

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly now: () => number;
  private readonly maxKeys: number;

  constructor(options: { now?: () => number; maxKeys?: number } = {}) {
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? DEFAULT_MAX_KEYS;
  }

  get size(): number {
    return this.buckets.size;
  }

  // One request of the class from the key: allowed, consuming a token, or
  // refused with the whole seconds until the next token.
  take(limitClass: LimitClass, key: string | null): Taken {
    const { perHour, burst } = LIMITS[limitClass];
    const id = `${limitClass} ${key ?? SHARED_KEY}`;
    const now = this.now();
    const perMs = perHour / HOUR_MS;
    const held = this.buckets.get(id);
    // A clock stepped back adds nothing.
    const elapsed = held ? Math.max(0, now - held.at) : 0;
    const tokens = held ? Math.min(burst, held.tokens + elapsed * perMs) : burst;
    // Most recently used last.
    this.buckets.delete(id);
    if (tokens < 1) {
      this.buckets.set(id, { tokens, at: now });
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / perMs / 1000)) };
    }
    this.buckets.set(id, { tokens: tokens - 1, at: now });
    while (this.buckets.size > this.maxKeys) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return { ok: true };
  }
}
