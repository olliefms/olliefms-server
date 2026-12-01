import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
  RP_ORIGIN: "https://fleet.example.com",
};
const ISSUER = "https://id.example.com";
const external = { ...base, OIDC_ISSUER: ISSUER };

const fails = (env: Record<string, string>, pattern: RegExp) =>
  expect(() => loadConfig(env)).toThrow(pattern);

describe("API_RESOURCE", () => {
  it("defaults to PUBLIC_BASE_URL", () => {
    expect(loadConfig(base).apiResource).toBe("https://fleet.example.com");
  });
  it("takes an explicit origin", () => {
    expect(loadConfig({ ...base, API_RESOURCE: "https://api.example.com" }).apiResource).toBe(
      "https://api.example.com",
    );
  });
  it.each([
    "https://api.example.com/",
    "https://api.example.com/v1",
    "https://api.example.com?x=1",
    "not a url",
    "HTTPS://API.example.com",
  ])("refuses %j, which is not an origin", (value) => {
    fails({ ...base, API_RESOURCE: value }, /^Invalid configuration: API_RESOURCE: /);
  });
  it("refuses a derived value that is not an origin in external mode", () => {
    fails({ ...external, PUBLIC_BASE_URL: "https://fleet.example.com/app" }, /API_RESOURCE/);
  });
});

describe("built-in mode", () => {
  it("has no issuer configuration", () => {
    expect(loadConfig(base).oidc).toBeNull();
    expect(loadConfig({ ...base, OIDC_ISSUER: "" }).oidc).toBeNull();
  });
  it("keeps OIDC_SCOPE_PREFIX, the one OIDC_* setting of both modes", () => {
    expect(loadConfig({ ...base, OIDC_SCOPE_PREFIX: "fleet:" }).scopePrefix).toBe("fleet:");
  });
  it.each([
    ["OIDC_AUDIENCE", "https://fleet.example.com"],
    ["OIDC_CLIENT_IDS", "a"],
    ["OIDC_ALGORITHMS", "RS256"],
    ["OIDC_JWKS_URI", "https://id.example.com/jwks"],
    ["OIDC_CLOCK_TOLERANCE_SECONDS", "60"],
    ["OIDC_REQUIRE_AT_JWT", "true"],
    ["OIDC_SCOPE_CLAIM", "permissions"],
  ])("refuses %s without OIDC_ISSUER", (name, value) => {
    fails({ ...base, [name]: value }, new RegExp(`^Invalid configuration: ${name}: .*OIDC_ISSUER`));
  });
  it("ignores an empty OIDC_* value", () => {
    expect(loadConfig({ ...base, OIDC_AUDIENCE: "" }).oidc).toBeNull();
  });
  it.each(["OIDC_ISSUERS_FILE", "OIDC_ISSUER_URL", "OIDC_PROVISIONING"])(
    "refuses the unknown name %s",
    (name) => {
      fails({ ...base, [name]: "x" }, new RegExp(`^Invalid configuration: ${name}: unknown setting`));
      fails({ ...external, [name]: "x" }, new RegExp(`^Invalid configuration: ${name}: unknown setting`));
    },
  );
  it("allows IDP_* settings", () => {
    expect(loadConfig({ ...base, IDP_ISSUER: "https://fleet.example.com/idp" }).oidc).toBeNull();
  });
});

describe("external mode", () => {
  it("applies the defaults", () => {
    const { oidc, apiResource } = loadConfig(external);
    expect(oidc).toEqual({
      issuer: ISSUER,
      audiences: [apiResource],
      clientIds: [],
      algorithms: ["RS256", "ES256", "PS256", "EdDSA"],
      jwksUri: null,
      clockToleranceSeconds: 60,
      requireAtJwt: false,
      scopeClaim: null,
    });
  });
  it("keeps the issuer exactly as given", () => {
    expect(loadConfig({ ...base, OIDC_ISSUER: "https://id.example.com/" }).oidc?.issuer).toBe(
      "https://id.example.com/",
    );
    expect(loadConfig({ ...base, OIDC_ISSUER: "https://id.example.com/realms/a" }).oidc?.issuer).toBe(
      "https://id.example.com/realms/a",
    );
  });
  it.each(["http://localhost:4000", "http://127.0.0.1:4000", "http://127.10.20.30", "http://[::1]:4000"])(
    "accepts the loopback http issuer %s",
    (issuer) => {
      expect(loadConfig({ ...base, OIDC_ISSUER: issuer }).oidc?.issuer).toBe(issuer);
    },
  );
  it.each([
    "http://id.example.com",
    "http://10.0.0.1",
    "http://localhost.example.com",
    "ftp://id.example.com",
    "https://id.example.com?x=1",
    "https://id.example.com#x",
    "https://id.example.com?",
    "https://user:pass@id.example.com",
    "id.example.com",
  ])("refuses the issuer %j", (issuer) => {
    fails({ ...base, OIDC_ISSUER: issuer }, /^Invalid configuration: OIDC_ISSUER: /);
  });
  it("applies the same rule to OIDC_JWKS_URI", () => {
    expect(loadConfig({ ...external, OIDC_JWKS_URI: "https://keys.example.com/jwks" }).oidc?.jwksUri).toBe(
      "https://keys.example.com/jwks",
    );
    fails(
      { ...external, OIDC_JWKS_URI: "http://keys.example.com/jwks" },
      /^Invalid configuration: OIDC_JWKS_URI: /,
    );
  });
  it("reads lists", () => {
    const { oidc } = loadConfig({
      ...external,
      OIDC_AUDIENCE: "https://fleet.example.com, fleet-web",
      OIDC_CLIENT_IDS: "a,b , c",
      OIDC_ALGORITHMS: "ES384,PS512",
    });
    expect(oidc?.audiences).toEqual(["https://fleet.example.com", "fleet-web"]);
    expect(oidc?.clientIds).toEqual(["a", "b", "c"]);
    expect(oidc?.algorithms).toEqual(["ES384", "PS512"]);
  });
  it("reads * as any client", () => {
    expect(loadConfig({ ...external, OIDC_CLIENT_IDS: "*" }).oidc?.clientIds).toEqual([]);
    expect(
      loadConfig({ ...external, OIDC_CLIENT_IDS: "*", OIDC_AUDIENCE: "https://fleet.example.com" }).oidc
        ?.clientIds,
    ).toEqual([]);
  });
  it("refuses * when the audience is set to something other than API_RESOURCE", () => {
    fails({ ...external, OIDC_CLIENT_IDS: "*", OIDC_AUDIENCE: "fleet-web" }, /OIDC_CLIENT_IDS/);
    fails(
      { ...external, OIDC_CLIENT_IDS: "*", OIDC_AUDIENCE: "https://fleet.example.com,fleet-web" },
      /OIDC_CLIENT_IDS/,
    );
    fails({ ...external, OIDC_CLIENT_IDS: "a,*" }, /OIDC_CLIENT_IDS/);
  });
  it.each(["none", "HS256", "HS384", "HS512", "RS256,none", "rs256", "ES256K", ""])(
    "refuses OIDC_ALGORITHMS=%j",
    (value) => {
      if (value === "") {
        // Empty is unset.
        expect(loadConfig({ ...external, OIDC_ALGORITHMS: value }).oidc?.algorithms).toHaveLength(4);
        return;
      }
      fails({ ...external, OIDC_ALGORITHMS: value }, /^Invalid configuration: OIDC_ALGORITHMS: /);
    },
  );
  it("reads the tolerance, the at+jwt switch and the scope claim", () => {
    const { oidc } = loadConfig({
      ...external,
      OIDC_CLOCK_TOLERANCE_SECONDS: "0",
      OIDC_REQUIRE_AT_JWT: "true",
      OIDC_SCOPE_CLAIM: "permissions",
    });
    expect(oidc?.clockToleranceSeconds).toBe(0);
    expect(oidc?.requireAtJwt).toBe(true);
    expect(oidc?.scopeClaim).toBe("permissions");
  });
  it.each(["-1", "1.5", "x", "100000"])("refuses OIDC_CLOCK_TOLERANCE_SECONDS=%j", (value) => {
    fails({ ...external, OIDC_CLOCK_TOLERANCE_SECONDS: value }, /OIDC_CLOCK_TOLERANCE_SECONDS/);
  });
  it("refuses an OIDC_REQUIRE_AT_JWT that is not true or false", () => {
    fails({ ...external, OIDC_REQUIRE_AT_JWT: "yes" }, /OIDC_REQUIRE_AT_JWT/);
  });
  it.each(["IDP_ISSUER", "IDP_SIGNING_ALG", "IDP_ANYTHING"])("refuses %s", (name) => {
    fails({ ...external, [name]: "x" }, new RegExp(`^Invalid configuration: ${name}: `));
  });
  it("names the setting and never its value", () => {
    try {
      loadConfig({ ...base, OIDC_ISSUER: "http://secret-host.example.com" });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain("secret-host");
    }
  });
});
