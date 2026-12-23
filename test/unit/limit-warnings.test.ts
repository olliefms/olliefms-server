import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import {
  limitWarnings,
  resolveClientAddress,
  setClientAddressWarner,
  trustedProxySet,
} from "../../src/core/http/clientAddress.js";

// What boot says about proxy trust and RATE_LIMIT, and the runtime warning for
// a loopback proxy nobody listed (docs/design/rate-limiter.md).

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
};
const external = { ...base, OIDC_ISSUER: "https://issuer.example.com" };
const said = (env: Record<string, string>) => limitWarnings(loadConfig(env));
const warnings = (env: Record<string, string>) =>
  said(env)
    .filter((line) => line.level === "warn")
    .map((line) => line.message);
const info = (env: Record<string, string>) =>
  said(env)
    .filter((line) => line.level === "info")
    .map((line) => line.message);

describe("limitWarnings", () => {
  it("built-in, on, no TRUSTED_PROXIES: one warning naming both limiters", () => {
    const lines = warnings(base);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^TRUSTED_PROXIES is empty/);
    expect(lines[0]).toMatch(/sign-in limiter/);
    expect(lines[0]).toMatch(/one bucket per class/);
    expect(info(base)).toEqual([]);
  });

  it("built-in, off, no TRUSTED_PROXIES: the sign-in limiter's warning, and the off line", () => {
    const env = { ...base, RATE_LIMIT: "off" };
    const lines = warnings(env);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/sign-in limiter/);
    expect(lines[0]).not.toMatch(/bucket/);
    expect(info(env)).toEqual([
      "RATE_LIMIT is off: no per-network limits; your reverse proxy must limit token, sign-in, authorize, " +
        "link, unlock and pairing routes",
    ]);
  });

  it("external, on, no TRUSTED_PROXIES: the per-network limits' warning alone", () => {
    const lines = warnings(external);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/one bucket per class/);
    expect(lines[0]).not.toMatch(/sign-in limiter/);
  });

  it("external, off, no TRUSTED_PROXIES: no limiter to warn about, only the off line", () => {
    const env = { ...external, RATE_LIMIT: "off" };
    expect(warnings(env)).toEqual([]);
    expect(info(env)).toHaveLength(1);
  });

  it("says nothing about trust once TRUSTED_PROXIES is set", () => {
    expect(warnings({ ...base, TRUSTED_PROXIES: "127.0.0.1/32,::1/128" })).toEqual([]);
    expect(warnings({ ...external, TRUSTED_PROXIES: "10.0.0.0/8" })).toEqual([]);
  });

  it("mentions a missing proxy secret once proxies are trusted", () => {
    const env = { ...base, TRUSTED_PROXIES: "127.0.0.1/32" };
    expect(info(env)).toEqual([expect.stringMatching(/^TRUSTED_PROXY_SECRET is unset/)]);
    expect(info({ ...env, TRUSTED_PROXY_SECRET: "s".repeat(32) })).toEqual([]);
    expect(info(base)).toEqual([]);
    expect(info({ ...external, TRUSTED_PROXIES: "10.0.0.0/8", RATE_LIMIT: "off" })).toHaveLength(1);
    for (const bad of ["short", "x".repeat(31), `${"x".repeat(32)} y`])
      expect(() => loadConfig({ ...env, TRUSTED_PROXY_SECRET: bad })).toThrow(/TRUSTED_PROXY_SECRET/);
  });

  it.each(["0.0.0.0/0", "::/0", "127.0.0.1/32,0.0.0.0/0"])(
    "warns that %s lets every peer name any client",
    (proxies) => {
      for (const env of [base, external, { ...base, RATE_LIMIT: "off" }]) {
        const lines = warnings({ ...env, TRUSTED_PROXIES: proxies });
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/prefix 0/);
        expect(lines[0]).toMatch(/any client/);
      }
    },
  );
});

describe("the runtime warnings", () => {
  it("warns once about X-Forwarded-For from a loopback peer that is not trusted", () => {
    const lines: string[] = [];
    setClientAddressWarner((message) => lines.push(message));
    try {
      const none = trustedProxySet([]);
      // No header, or a trusted loopback proxy: nothing to say.
      resolveClientAddress("127.0.0.1", [], none);
      resolveClientAddress("127.0.0.1", ["198.51.100.1"], trustedProxySet(["127.0.0.1/32"]));
      expect(lines).toEqual([]);
      expect(resolveClientAddress("127.0.0.1", ["198.51.100.1"], none)).toBeNull();
      resolveClientAddress("::1", ["198.51.100.1"], none);
      resolveClientAddress("::ffff:127.0.0.1", ["198.51.100.1"], none);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/loopback/);
      expect(lines[0]).toMatch(/TRUSTED_PROXIES/);
      expect(lines[0]).toMatch(/the limiters/);
    } finally {
      setClientAddressWarner(undefined);
    }
  });

  it("believes a trusted address only with the proxy's secret, and warns once without it", () => {
    const lines: string[] = [];
    setClientAddressWarner((message) => lines.push(message));
    try {
      const secret = "s".repeat(32);
      const proxies = trustedProxySet(["127.0.0.1/32", "10.0.0.0/8"], secret);
      const client = (peer: string, given?: string | null) =>
        resolveClientAddress(peer, ["198.51.100.1"], proxies, given);
      expect(client("127.0.0.1", secret)).toBe("198.51.100.1");
      expect(lines).toEqual([]);
      for (const wrong of [undefined, null, "", "s".repeat(31), `${secret}, ${secret}`])
        expect(client("127.0.0.1", wrong)).toBeNull();
      expect(client("10.0.0.7", "guess")).toBe("10.0.0.7");
      expect(lines).toEqual([expect.stringMatching(/X-OllieFMS-Proxy-Secret/)]);
      // The secret from an address nobody trusts is worth nothing.
      expect(client("203.0.113.5", secret)).toBe("203.0.113.5");
    } finally {
      setClientAddressWarner(undefined);
    }
  });

  it("speaks of the limiters, not the sign-in limiter alone", () => {
    const lines: string[] = [];
    setClientAddressWarner((message) => lines.push(message));
    try {
      resolveClientAddress("172.18.0.1", ["198.51.100.1"], trustedProxySet([]));
      resolveClientAddress("10.0.0.1", ["nonsense"], trustedProxySet(["10.0.0.0/8"]));
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).toMatch(/the limiters/);
        expect(line).not.toMatch(/the sign-in limiter/);
      }
    } finally {
      setClientAddressWarner(undefined);
    }
  });
});
