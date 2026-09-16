import { describe, expect, it, vi } from "vitest";
import { MemoryHotState } from "../../src/hotstate/memory.js";

describe("MemoryHotState", () => {
  it("stores the current position per asset", async () => {
    const h = new MemoryHotState();
    await h.setCurrentPosition("a1", { lat: 1, lng: 2, fixAt: "2026-01-01T00:00:00Z", deviceId: "d" });
    expect(await h.getCurrentPosition("a1")).toMatchObject({ lat: 1, lng: 2 });
    expect(await h.getCurrentPosition("a2")).toBeNull();
  });
  it("publishes to subscribers and unsubscribes", async () => {
    const h = new MemoryHotState();
    const fn = vi.fn();
    const off = h.subscribe("positions", fn);
    await h.publish("positions", { x: 1 });
    off();
    await h.publish("positions", { x: 2 });
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it("detects nonce replay within the ttl", async () => {
    vi.useFakeTimers();
    const h = new MemoryHotState();
    expect(await h.nonceSeen("dev1", "n", 10)).toBe(false);
    expect(await h.nonceSeen("dev1", "n", 10)).toBe(true);
    vi.advanceTimersByTime(11_000);
    expect(await h.nonceSeen("dev1", "n", 10)).toBe(false);
    vi.useRealTimers();
  });
  it("rate limits in a window", async () => {
    vi.useFakeTimers();
    const h = new MemoryHotState();
    expect(await h.rateLimit("k", 2, 60)).toEqual({ allowed: true, remaining: 1 });
    expect(await h.rateLimit("k", 2, 60)).toEqual({ allowed: true, remaining: 0 });
    expect(await h.rateLimit("k", 2, 60)).toEqual({ allowed: false, remaining: 0 });
    vi.advanceTimersByTime(61_000);
    expect((await h.rateLimit("k", 2, 60)).allowed).toBe(true);
    vi.useRealTimers();
  });
});
