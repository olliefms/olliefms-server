import { describe, expect, it } from "vitest";
import { LIMITS, RateLimiter, SHARED_KEY } from "../../src/core/http/limiter.js";

// The in-memory per-network limiter (docs/design/rate-limiter.md): a token
// bucket per (class, key), an injected clock, a bounded map.

const HOUR = 3600_000;

function clock(start = 1_000_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

describe("RateLimiter", () => {
  it("register: a burst of 2, then 5 an hour, with the wait to the next token", () => {
    expect(LIMITS.register).toEqual({ perHour: 5, burst: 2 });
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
    // Refills to the burst, never beyond.
    c.advance(10 * HOUR);
    expect(limiter.take("register", "198.51.100.0/24").ok).toBe(true);
    expect(limiter.take("register", "198.51.100.0/24").ok).toBe(true);
    expect(limiter.take("register", "198.51.100.0/24").ok).toBe(false);
  });

  it("never adds tokens when the clock steps back", () => {
    const c = clock();
    const limiter = new RateLimiter({ now: c.now });
    limiter.take("register", "k");
    limiter.take("register", "k");
    c.advance(-10 * HOUR);
    expect(limiter.take("register", "k")).toEqual({ ok: false, retryAfterSeconds: 720 });
    c.advance(10 * HOUR);
    expect(limiter.take("register", "k").ok).toBe(true);
  });

  it("keeps one bucket per key, and all callers with no network share one", () => {
    const limiter = new RateLimiter({ now: clock().now });
    for (let i = 0; i < 2; i++) expect(limiter.take("register", "a").ok).toBe(true);
    expect(limiter.take("register", "a").ok).toBe(false);
    expect(limiter.take("register", "b").ok).toBe(true);
    expect(limiter.take("register", null).ok).toBe(true);
    expect(limiter.take("register", SHARED_KEY).ok).toBe(true);
    expect(limiter.take("register", null).ok).toBe(false);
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
  });

  it("is never more than the default bound", () => {
    const limiter = new RateLimiter({ now: clock().now });
    for (let i = 0; i < 10_050; i++) limiter.take("register", `k${i}`);
    expect(limiter.size).toBe(10_000);
  });
});
