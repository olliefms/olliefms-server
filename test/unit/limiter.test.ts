import { describe, expect, it } from "vitest";
import { LIMITS, type LimitClass, RateLimiter, SHARED_KEY } from "../../src/core/http/limiter.js";

// The in-memory per-network limiter (docs/design/rate-limiter.md): a token
// bucket per (class, key), an injected clock, a bounded map.

const MINUTE = 60_000;
const HOUR = 3600_000;

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

// Each class: its rate, its burst, and the wait from an empty bucket to the
// next token (whole seconds, at least 1).
const TABLE: [LimitClass, { tokens: number; windowMs: number; burst: number }, number][] = [
  ["token", { tokens: 60, windowMs: MINUTE, burst: 20 }, 1],
  ["token-failure", { tokens: 20, windowMs: MINUTE, burst: 10 }, 3],
  ["authorize", { tokens: 60, windowMs: MINUTE, burst: 30 }, 1],
  ["sign-in", { tokens: 20, windowMs: MINUTE, burst: 10 }, 3],
  ["passkey", { tokens: 20, windowMs: MINUTE, burst: 10 }, 3],
  ["reset", { tokens: 20, windowMs: MINUTE, burst: 10 }, 3],
  ["unlock", { tokens: 60, windowMs: MINUTE, burst: 30 }, 1],
  ["pair", { tokens: 10, windowMs: MINUTE, burst: 10 }, 6],
  ["tracking", { tokens: 60, windowMs: MINUTE, burst: 30 }, 1],
  ["tracking-failure", { tokens: 30, windowMs: MINUTE, burst: 10 }, 2],
  ["tracking-signup", { tokens: 10, windowMs: HOUR, burst: 5 }, 360],
  ["register", { tokens: 5, windowMs: HOUR, burst: 2 }, 720],
  ["write", { tokens: 300, windowMs: MINUTE, burst: 150 }, 1],
  ["write-demo", { tokens: 30, windowMs: MINUTE, burst: 60 }, 2],
  ["read-demo", { tokens: 120, windowMs: MINUTE, burst: 120 }, 1],
  ["write-visitor", { tokens: 60, windowMs: MINUTE, burst: 60 }, 1],
  ["read-visitor", { tokens: 600, windowMs: MINUTE, burst: 600 }, 1],
  ["write-visitor-company", { tokens: 1200, windowMs: HOUR, burst: 600 }, 3],
  ["read-visitor-company", { tokens: 1500, windowMs: MINUTE, burst: 1500 }, 1],
  ["demo-start", { tokens: 12, windowMs: HOUR, burst: 8 }, 300],
  ["write-service", { tokens: 1200, windowMs: MINUTE, burst: 600 }, 1],
];

describe("RateLimiter", () => {
  it("has exactly the classes of the design, with their numbers", () => {
    expect(Object.keys(LIMITS).sort()).toEqual(TABLE.map(([name]) => name).sort());
    for (const [name, numbers] of TABLE) expect(LIMITS[name]).toEqual(numbers);
  });

  it.each(TABLE)("%s: the burst, then a refusal with the exact wait, then refill", (name, numbers, wait) => {
    const c = clock();
    const limiter = new RateLimiter({ now: c.now });
    for (let i = 0; i < numbers.burst; i++) expect(limiter.take(name, "k")).toEqual({ ok: true });
    expect(limiter.take(name, "k")).toEqual({ ok: false, retryAfterSeconds: wait });
    // One token's worth of time, less a millisecond: still refused.
    const perToken = numbers.windowMs / numbers.tokens;
    c.advance(perToken - 1);
    expect(limiter.take(name, "k").ok).toBe(false);
    c.advance(1);
    expect(limiter.take(name, "k")).toEqual({ ok: true });
    expect(limiter.take(name, "k").ok).toBe(false);
    // A whole window refills to the burst, never beyond.
    c.advance(10 * numbers.windowMs);
    for (let i = 0; i < numbers.burst; i++) expect(limiter.take(name, "k").ok).toBe(true);
    expect(limiter.take(name, "k").ok).toBe(false);
  });

  it("register: a burst of 2, then 5 an hour, with the wait to the next token", () => {
    const c = clock();
    const limiter = new RateLimiter({ now: c.now });
    expect(limiter.take("register", "198.51.100.0/24")).toEqual({ ok: true });
    expect(limiter.take("register", "198.51.100.0/24")).toEqual({ ok: true });
    expect(limiter.take("register", "198.51.100.0/24")).toEqual({ ok: false, retryAfterSeconds: 720 });
    c.advance(700_000);
    expect(limiter.take("register", "198.51.100.0/24")).toEqual({ ok: false, retryAfterSeconds: 20 });
    c.advance(20_000);
    expect(limiter.take("register", "198.51.100.0/24")).toEqual({ ok: true });
    expect(limiter.take("register", "198.51.100.0/24").ok).toBe(false);
  });

  it("keeps the classes apart: draining one leaves another full", () => {
    const limiter = new RateLimiter({ now: clock().now });
    for (let i = 0; i < 10; i++) limiter.take("sign-in", "k");
    expect(limiter.take("sign-in", "k").ok).toBe(false);
    expect(limiter.take("passkey", "k").ok).toBe(true);
    expect(limiter.peek("token-failure", "k")).toEqual({ ok: true });
  });

  it("never adds tokens when the clock steps back, and does not freeze", () => {
    const c = clock();
    const limiter = new RateLimiter({ now: c.now });
    limiter.take("register", "k");
    limiter.take("register", "k");
    c.advance(-10 * HOUR);
    expect(limiter.take("register", "k")).toEqual({ ok: false, retryAfterSeconds: 720 });
    expect(limiter.peek("register", "k")).toEqual({ ok: false, retryAfterSeconds: 720 });
    // From the stepped-back time on, it refills as usual.
    c.advance(720_000);
    expect(limiter.take("register", "k").ok).toBe(true);
  });

  it("peek spends nothing, says what take would", () => {
    const c = clock();
    const limiter = new RateLimiter({ now: c.now });
    expect(limiter.peek("token-failure", "k")).toEqual({ ok: true });
    for (let i = 0; i < 9; i++) limiter.take("token-failure", "k");
    // One left: peek any number of times, it is still there.
    for (let i = 0; i < 5; i++) expect(limiter.peek("token-failure", "k")).toEqual({ ok: true });
    expect(limiter.take("token-failure", "k")).toEqual({ ok: true });
    expect(limiter.peek("token-failure", "k")).toEqual({ ok: false, retryAfterSeconds: 3 });
    c.advance(2000);
    expect(limiter.peek("token-failure", "k")).toEqual({ ok: false, retryAfterSeconds: 1 });
    c.advance(1000);
    expect(limiter.peek("token-failure", "k")).toEqual({ ok: true });
  });

  it("peek makes no entry for an absent key and does not move the LRU order", () => {
    const limiter = new RateLimiter({ now: clock().now, maxKeys: 2 });
    expect(limiter.peek("token", "nobody")).toEqual({ ok: true });
    expect(limiter.size).toBe(0);
    for (const key of ["a", "b"]) for (let i = 0; i < 20; i++) limiter.take("token", key);
    // a is the least recent. Peeking it must not save it from eviction.
    expect(limiter.peek("token", "a").ok).toBe(false);
    limiter.take("token", "c");
    expect(limiter.size).toBe(2);
    // a was evicted, so it starts full; b was not.
    expect(limiter.peek("token", "a")).toEqual({ ok: true });
    expect(limiter.peek("token", "b").ok).toBe(false);
  });

  it("keeps one bucket per key, and all callers with no network share one", () => {
    const limiter = new RateLimiter({ now: clock().now });
    for (let i = 0; i < 2; i++) expect(limiter.take("register", "a").ok).toBe(true);
    expect(limiter.take("register", "a").ok).toBe(false);
    expect(limiter.take("register", "b").ok).toBe(true);
    expect(limiter.take("register", null).ok).toBe(true);
    expect(limiter.take("register", SHARED_KEY).ok).toBe(true);
    expect(limiter.take("register", null).ok).toBe(false);
    expect(limiter.peek("register", null).ok).toBe(false);
  });

  it("holds at most maxKeys buckets, evicting the least recently used", () => {
    const limiter = new RateLimiter({ now: clock().now, maxKeys: 3 });
    for (const key of ["a", "b", "c"]) {
      limiter.take("register", key);
      limiter.take("register", key);
    }
    // a is used again, so b is the least recent when d arrives.
    expect(limiter.take("register", "a").ok).toBe(false);
    limiter.take("register", "d");
    expect(limiter.size).toBe(3);
    // b was evicted, so it starts full again; c was not.
    expect(limiter.take("register", "b").ok).toBe(true);
    expect(limiter.size).toBe(3);
    expect(limiter.take("register", "d").ok).toBe(true);
    expect(limiter.take("register", "d").ok).toBe(false);
  });

  it("is never more than the default bound of 50 000, across every class", () => {
    const limiter = new RateLimiter({ now: clock().now });
    for (let i = 0; i < 30_000; i++) limiter.take("token", `k${i}`);
    for (let i = 0; i < 30_000; i++) limiter.take("unlock", `k${i}`);
    expect(limiter.size).toBe(50_000);
    // The first token keys were the least recent: evicted, so full again.
    expect(limiter.peek("token", "k0")).toEqual({ ok: true });
  });

  it("defaults to a monotonic clock", () => {
    const limiter = new RateLimiter();
    for (let i = 0; i < 2; i++) expect(limiter.take("register", "k").ok).toBe(true);
    const refused = limiter.take("register", "k");
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.retryAfterSeconds).toBeGreaterThan(700);
    // A wall-clock step cannot reach it.
    const realNow = Date.now;
    Date.now = () => realNow() + 10 * HOUR;
    try {
      expect(limiter.take("register", "k").ok).toBe(false);
    } finally {
      Date.now = realNow;
    }
  });
});
