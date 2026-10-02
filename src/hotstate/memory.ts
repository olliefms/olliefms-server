import type { HotState } from "./types.js";

const DEFAULT_MAX_KEYS = 10_000;

export class MemoryHotState implements HotState {
  // Keys can be attacker-chosen, so expired windows must be dropped. A new
  // window is inserted at the back, which keeps the map in start order. The
  // sweep stops at the first live window instead of scanning every key.
  private windows = new Map<string, { expiresAt: number; count: number }>();

  constructor(private readonly maxKeys = DEFAULT_MAX_KEYS) {}

  async rateLimit(key: string, limit: number, windowSeconds: number) {
    const now = Date.now();
    for (const [k, { expiresAt }] of this.windows) {
      if (expiresAt > now) break;
      this.windows.delete(k);
    }
    const w = this.windows.get(key);
    // With mixed window lengths an expired window can sit behind a live one.
    if (!w || w.expiresAt <= now) {
      this.windows.delete(key);
      // A full store refuses a new key. An existing key still updates below.
      if (this.windows.size >= this.maxKeys) return { allowed: false, remaining: 0 };
      this.windows.set(key, { expiresAt: now + windowSeconds * 1000, count: 1 });
      return { allowed: true, remaining: limit - 1 };
    }
    if (w.count >= limit) return { allowed: false, remaining: 0 };
    w.count += 1;
    return { allowed: true, remaining: limit - w.count };
  }

  // A refund that arrives after its window rolled over lands in the next one,
  // so stop at zero rather than bank attempts there.
  async refund(key: string) {
    const w = this.windows.get(key);
    if (w && w.count > 0) w.count -= 1;
  }
}
