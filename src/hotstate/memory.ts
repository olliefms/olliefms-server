import type { HotState, PositionFix } from "./types.js";

export class MemoryHotState implements HotState {
  private positions = new Map<string, PositionFix>();
  private subs = new Map<string, Set<(m: unknown) => void>>();
  private nonces = new Map<string, number>();
  private windows = new Map<string, { start: number; count: number }>();

  async setCurrentPosition(assetId: string, fix: PositionFix) {
    this.positions.set(assetId, fix);
  }
  async getCurrentPosition(assetId: string) {
    return this.positions.get(assetId) ?? null;
  }

  async publish(channel: string, message: unknown) {
    for (const fn of this.subs.get(channel) ?? []) fn(message);
  }
  subscribe(channel: string, fn: (m: unknown) => void) {
    const set = this.subs.get(channel) ?? new Set();
    set.add(fn);
    this.subs.set(channel, set);
    return () => {
      set.delete(fn);
    };
  }

  async nonceSeen(scope: string, nonce: string, ttlSeconds: number) {
    const key = `${scope}:${nonce}`;
    const now = Date.now();
    for (const [k, exp] of this.nonces) if (exp <= now) this.nonces.delete(k);
    if (this.nonces.has(key)) return true;
    this.nonces.set(key, now + ttlSeconds * 1000);
    return false;
  }

  async rateLimit(key: string, limit: number, windowSeconds: number) {
    const now = Date.now();
    const w = this.windows.get(key);
    if (!w || now - w.start >= windowSeconds * 1000) {
      this.windows.set(key, { start: now, count: 1 });
      return { allowed: true, remaining: limit - 1 };
    }
    if (w.count >= limit) return { allowed: false, remaining: 0 };
    w.count += 1;
    return { allowed: true, remaining: limit - w.count };
  }
}
