import { describe, expect, it, vi } from "vitest";

// Every unlock compares a hash in constant time, whether or not the device
// exists, so an unknown id costs what a wrong secret does.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const crypto = await import("node:crypto");
const { hashSecret, secretMatches, newDeviceSecret, newDeviceToken } = await import(
  "../../src/core/auth/devices.js"
);

describe("secretMatches", () => {
  it("runs timingSafeEqual for an unknown device, a wrong secret and the right one", () => {
    const secret = newDeviceSecret();
    const compare = vi.mocked(crypto.timingSafeEqual);
    for (const [stored, given, expected] of [
      [undefined, secret, false],
      [hashSecret(secret), "wrong", false],
      [hashSecret(secret), "", false],
      [hashSecret(secret), "x".repeat(4096), false],
      [hashSecret(secret), secret, true],
    ] as const) {
      compare.mockClear();
      expect(secretMatches(stored, given)).toBe(expected);
      expect(compare).toHaveBeenCalledTimes(1);
    }
  });

  it("makes 256-bit secrets and olldv_ tokens, never the same twice", () => {
    const secrets = new Set(Array.from({ length: 50 }, () => newDeviceSecret()));
    expect(secrets.size).toBe(50);
    for (const s of secrets) expect(Buffer.from(s, "base64url")).toHaveLength(32);
    expect(newDeviceToken()).toMatch(/^olldv_[A-Za-z0-9_-]{43}$/);
  });
});
