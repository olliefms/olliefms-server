import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { defaultGateway, gatewayIn } from "../../src/core/http/defaultGateway.js";

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
};

describe("loadConfig: jobs and geocoding", () => {
  it("runs jobs and geocodes with Census and Nominatim by default", () => {
    const c = loadConfig(base);
    expect(c.jobs).toBe(true);
    expect(c.geocoding).toEqual({
      censusUrl: "https://geocoding.geo.census.gov",
      nominatimUrl: "https://nominatim.openstreetmap.org",
      contact: null,
    });
  });
  it("turns either off", () => {
    expect(loadConfig({ ...base, JOBS: "off" }).jobs).toBe(false);
    expect(loadConfig({ ...base, GEOCODING: "off" }).geocoding).toBeNull();
    expect(() => loadConfig({ ...base, JOBS: "no" })).toThrow(
      /^Invalid configuration: JOBS: must be on or off$/,
    );
    expect(() => loadConfig({ ...base, GEOCODING: "true" })).toThrow(/GEOCODING: must be on or off/);
  });
  it("takes another Nominatim and a contact", () => {
    const c = loadConfig({
      ...base,
      NOMINATIM_URL: "https://nominatim.example.com/",
      GEOCODING_CONTACT: "ops@example.com",
    });
    expect(c.geocoding).toMatchObject({
      nominatimUrl: "https://nominatim.example.com",
      contact: "ops@example.com",
    });
  });
  it.each([
    ["NOMINATIM_URL", "ftp://x.example.com"],
    ["NOMINATIM_URL", "https://user:pw@x.example.com"],
    ["CENSUS_GEOCODER_URL", "not a url"],
    ["GEOCODING_CONTACT", "nobody"],
  ])("refuses %s=%s", (name, value) => {
    expect(() => loadConfig({ ...base, [name]: value })).toThrow(
      new RegExp(`^Invalid configuration: ${name}: `),
    );
  });
});

describe("loadConfig", () => {
  it("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.port).toBe(3000);
    expect(c.authLocalSignIn).toBe(true);
    expect(c.scopePrefix).toBe("olliefms:");
  });
  it("needs no RP_ORIGIN, and ignores one still set", () => {
    const without = loadConfig(base);
    const withIt = loadConfig({ ...base, RP_ORIGIN: "https://fleet.example.com" });
    expect(withIt).toEqual(without);
    expect(without).not.toHaveProperty("rpOrigin");
  });
  it("loads an empty scope prefix and a custom one", () => {
    expect(loadConfig({ ...base, OIDC_SCOPE_PREFIX: "" }).scopePrefix).toBe("");
    expect(loadConfig({ ...base, OIDC_SCOPE_PREFIX: "fleet.example-1_a:" }).scopePrefix).toBe(
      "fleet.example-1_a:",
    );
  });
  it.each(["olliefms", "Olliefms:", "*:", "a b:", ":", "-a:", "a::", " "])(
    "rejects the scope prefix %j",
    (prefix) => {
      expect(() => loadConfig({ ...base, OIDC_SCOPE_PREFIX: prefix })).toThrow(
        /^Invalid configuration: OIDC_SCOPE_PREFIX: /,
      );
    },
  );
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
    expect(loadConfig({ ...example, AUTH_SECRET: "x".repeat(32) }).scopePrefix).toBe("olliefms:");
  });
  it("reads TRUSTED_PROXIES as a list of addresses and CIDR blocks", () => {
    expect(loadConfig(base).trustedProxies).toEqual([]);
    expect(
      loadConfig({ ...base, TRUSTED_PROXIES: "127.0.0.1/32, ::1/128,10.0.0.0/8,192.0.2.7" }).trustedProxies,
    ).toEqual(["127.0.0.1/32", "::1/128", "10.0.0.0/8", "192.0.2.7"]);
    for (const bad of ["10.0.0.0/33", "::1/129", "fleet.example.com", "10.0.0.0/x", "*"]) {
      expect(() => loadConfig({ ...base, TRUSTED_PROXIES: bad })).toThrow(
        /^Invalid configuration: TRUSTED_PROXIES: /,
      );
    }
  });
  it("reads gateway in TRUSTED_PROXIES as the container network's gateway", () => {
    const gateway = defaultGateway();
    const load = () => loadConfig({ ...base, TRUSTED_PROXIES: "gateway,::1/128" }).trustedProxies;
    if (gateway) expect(load()).toEqual([gateway, "::1/128"]);
    else expect(load).toThrow(/TRUSTED_PROXIES: gateway works only in a container/);
  });
  it("finds the gateway of the default route with the lowest metric", () => {
    const table = (...rows: string[]) =>
      ["Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT", ...rows, ""].join(
        "\n",
      );
    const near = "eth0\t0000A8C0\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0";
    const far = "eth1\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0";
    const best = "eth0\t00000000\t0141A8C0\t0003\t0\t0\t0\t00000000\t0\t0\t0";
    expect(gatewayIn(table(near, far, best))).toBe("192.168.65.1");
    expect(gatewayIn(table(near, far))).toBe("10.0.0.1");
    expect(gatewayIn(table(near))).toBeNull();
    // A default route through a device alone, as a VPN's, has no gateway.
    expect(gatewayIn(table("tun0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0"))).toBeNull();
    expect(gatewayIn("")).toBeNull();
  });
  it("strips a trailing slash from PUBLIC_BASE_URL", () => {
    expect(
      loadConfig({ ...base, RP_ID: "x.example", PUBLIC_BASE_URL: "https://x.example/" }).publicBaseUrl,
    ).toBe("https://x.example");
  });
  it("gives a device credential 60 minutes unless DEVICE_CREDENTIAL_MINUTES says otherwise", () => {
    expect(loadConfig(base).deviceCredentialMinutes).toBe(60);
    expect(loadConfig({ ...base, DEVICE_CREDENTIAL_MINUTES: "1" }).deviceCredentialMinutes).toBe(1);
    expect(loadConfig({ ...base, DEVICE_CREDENTIAL_MINUTES: "1440" }).deviceCredentialMinutes).toBe(1440);
  });
  it.each(["0", "1441", "-5", "1.5", "60m", "abc", " 60", "1e2"])(
    "rejects DEVICE_CREDENTIAL_MINUTES %j at boot",
    (value) => {
      expect(() => loadConfig({ ...base, DEVICE_CREDENTIAL_MINUTES: value })).toThrow(
        /^Invalid configuration: DEVICE_CREDENTIAL_MINUTES: /,
      );
    },
  );

  // RATE_LIMIT: exactly on or off, in both modes; unset or empty is on.
  const externalBase = { ...base, OIDC_ISSUER: "https://issuer.example.com" };
  describe.each([
    ["built-in", base],
    ["external", externalBase],
  ])("RATE_LIMIT in %s mode", (_mode, env) => {
    it("is on when unset or empty", () => {
      expect(loadConfig(env).rateLimit).toBe("on");
      expect(loadConfig({ ...env, RATE_LIMIT: "" }).rateLimit).toBe("on");
    });
    it("reads on and off", () => {
      expect(loadConfig({ ...env, RATE_LIMIT: "on" }).rateLimit).toBe("on");
      expect(loadConfig({ ...env, RATE_LIMIT: "off" }).rateLimit).toBe("off");
    });
    it.each(["OFF", "On", "false", "0", "true", "1", " off", "no"])("rejects %j at boot", (value) => {
      expect(() => loadConfig({ ...env, RATE_LIMIT: value })).toThrow(
        /^Invalid configuration: RATE_LIMIT: must be on or off$/,
      );
    });
  });

  // RATE_LIMIT_STORE: memory (the default) or postgres.
  it("reads RATE_LIMIT_STORE, memory by default", () => {
    expect(loadConfig(base).rateLimitStore).toBe("memory");
    expect(loadConfig({ ...base, RATE_LIMIT_STORE: "" }).rateLimitStore).toBe("memory");
    expect(loadConfig({ ...base, RATE_LIMIT_STORE: "postgres" }).rateLimitStore).toBe("postgres");
    expect(() => loadConfig({ ...base, RATE_LIMIT_STORE: "redis" })).toThrow(
      /^Invalid configuration: RATE_LIMIT_STORE: must be memory or postgres$/,
    );
  });
});
