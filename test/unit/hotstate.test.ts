import { describe, expect, it, vi } from "vitest";
import { MemoryHotState } from "../../src/hotstate/memory.js";

describe("MemoryHotState", () => {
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
  it("drops expired windows so unique keys can't grow the map without bound", async () => {
    vi.useFakeTimers();
    const h = new MemoryHotState();
    const windows = (h as unknown as { windows: Map<string, unknown> }).windows;
    for (let i = 0; i < 100; i++) await h.rateLimit(`user:${i}`, 5, 60);
    expect(windows.size).toBe(100);
    vi.advanceTimersByTime(61_000);
    await h.rateLimit("user:new", 5, 60);
    expect([...windows.keys()]).toEqual(["user:new"]);
    vi.useRealTimers();
  });
  it("gives back exactly one counted attempt on refund", async () => {
    const h = new MemoryHotState();
    await h.rateLimit("k", 2, 60);
    await h.rateLimit("k", 2, 60);
    await h.refund("k");
    expect(await h.rateLimit("k", 2, 60)).toEqual({ allowed: true, remaining: 0 });
    expect((await h.rateLimit("k", 2, 60)).allowed).toBe(false);
  });
  it("never refunds more attempts than were counted", async () => {
    const h = new MemoryHotState();
    await h.rateLimit("k", 1, 60);
    await h.refund("k");
    await h.refund("k");
    expect((await h.rateLimit("k", 1, 60)).allowed).toBe(true);
    expect((await h.rateLimit("k", 1, 60)).allowed).toBe(false);
  });
  it("refuses a new key at the cap and still counts an existing one", async () => {
    const h = new MemoryHotState(2);
    expect((await h.rateLimit("a", 2, 60)).allowed).toBe(true);
    expect((await h.rateLimit("b", 2, 60)).allowed).toBe(true);
    expect((await h.rateLimit("c", 2, 60)).allowed).toBe(false);
    const windows = (h as unknown as { windows: Map<string, unknown> }).windows;
    expect(windows.size).toBe(2);
    expect((await h.rateLimit("a", 2, 60)).allowed).toBe(true);
    expect((await h.rateLimit("a", 2, 60)).allowed).toBe(false);
    expect(windows.size).toBe(2);
  });
  it("resets an expired window that sits behind a longer live one", async () => {
    vi.useFakeTimers();
    const h = new MemoryHotState();
    await h.rateLimit("ip:1", 10, 600);
    expect(await h.rateLimit("user:a", 1, 60)).toEqual({ allowed: true, remaining: 0 });
    expect((await h.rateLimit("user:a", 1, 60)).allowed).toBe(false);
    vi.advanceTimersByTime(61_000);
    expect(await h.rateLimit("user:a", 1, 60)).toEqual({ allowed: true, remaining: 0 });
    vi.useRealTimers();
  });
});
