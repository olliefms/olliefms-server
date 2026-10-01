import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
  RP_ORIGIN: "https://fleet.example.com",
};

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.authLocalSignIn).toBe(true);
    expect(c.trustedProxyHops).toBe(0);
  });
  it("rejects a negative TRUSTED_PROXY_HOPS", () => {
    expect(() => loadConfig({ ...base, TRUSTED_PROXY_HOPS: "-1" })).toThrow(/TRUSTED_PROXY_HOPS/);
  });
  it("rejects a short AUTH_SECRET", () => {
    expect(() => loadConfig({ ...base, AUTH_SECRET: "short" })).toThrow(/AUTH_SECRET/);
  });
  it("rejects the old .env.example AUTH_SECRET placeholder", () => {
    expect(() =>
      loadConfig({ ...base, AUTH_SECRET: "change-me-to-at-least-32-random-bytes-please" }),
    ).toThrow(/AUTH_SECRET.*placeholder/);
  });
  it("boots from the shipped .env.example only once AUTH_SECRET is set", () => {
    const example = parseEnv(readFileSync(new URL("../../.env.example", import.meta.url), "utf8"));
    expect(() => loadConfig(example)).toThrow(/AUTH_SECRET/);
    expect(() => loadConfig({ ...example, AUTH_SECRET: "x".repeat(32) })).not.toThrow();
  });
  it("strips a trailing slash from PUBLIC_BASE_URL", () => {
    expect(loadConfig({ ...base, PUBLIC_BASE_URL: "https://x.example/" }).publicBaseUrl).toBe(
      "https://x.example",
    );
  });
});
