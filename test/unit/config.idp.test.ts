import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { BACKLOG_SCOPE } from "../helpers/backlogScope.js";

const base = {
  DATABASE_URL: "postgres://u:p@h/db",
  AUTH_SECRET: "x".repeat(32),
  PUBLIC_BASE_URL: "https://fleet.example.com",
  RP_ID: "fleet.example.com",
};

const fails = (env: Record<string, string>, pattern: RegExp) =>
  expect(() => loadConfig(env)).toThrow(pattern);

describe("the built-in identity provider's settings", () => {
  it("default the issuer to PUBLIC_BASE_URL + /idp, RS256 and 15 minutes", () => {
    expect(loadConfig(base).idp).toEqual({
      issuer: "https://fleet.example.com/idp",
      signingAlg: "RS256",
      accessTokenTtlSeconds: 900,
      clientsFile: null,
      tenantClientsFile: null,
      instanceName: "OllieFMS",
      logoFile: null,
      bootstrapOwner: null,
      dcr: null,
      cimd: null,
      companySignInCidrs: [],
    });
  });

  it("take the bootstrap owner's username and password file together, or neither", () => {
    expect(
      loadConfig({
        ...base,
        IDP_BOOTSTRAP_OWNER_USERNAME: "ops",
        IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: "/run/secrets/owner",
      }).idp?.bootstrapOwner,
    ).toEqual({ username: "ops", passwordFile: "/run/secrets/owner" });
    fails(
      { ...base, IDP_BOOTSTRAP_OWNER_USERNAME: "ops" },
      /^Invalid configuration: IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: is needed with IDP_BOOTSTRAP_OWNER_USERNAME/,
    );
    fails(
      { ...base, IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: "/run/secrets/owner" },
      /^Invalid configuration: IDP_BOOTSTRAP_OWNER_USERNAME: is needed with IDP_BOOTSTRAP_OWNER_PASSWORD_FILE/,
    );
    fails(
      { ...base, IDP_BOOTSTRAP_OWNER_USERNAME: "ops", IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: " /x" },
      /IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: must be a path/,
    );
  });

  it("take the pages' instance name and logo path", () => {
    const idp = loadConfig({ ...base, IDP_INSTANCE_NAME: "Acme Fleet", IDP_LOGO_FILE: "/etc/logo.png" }).idp;
    expect(idp?.instanceName).toBe("Acme Fleet");
    expect(idp?.logoFile).toBe("/etc/logo.png");
    fails({ ...base, IDP_INSTANCE_NAME: " padded" }, /^Invalid configuration: IDP_INSTANCE_NAME: /);
    fails({ ...base, IDP_INSTANCE_NAME: "x".repeat(65) }, /^Invalid configuration: IDP_INSTANCE_NAME: /);
    fails({ ...base, IDP_INSTANCE_NAME: "bell\u0007" }, /^Invalid configuration: IDP_INSTANCE_NAME: /);
    fails({ ...base, IDP_LOGO_FILE: "/etc/logo.png\n" }, /^Invalid configuration: IDP_LOGO_FILE: /);
  });

  it("refuse an issuer whose host a passkey for RP_ID cannot serve", () => {
    fails({ ...base, IDP_ISSUER: "https://auth.example.net/idp" }, /IDP_ISSUER: its host must be RP_ID/);
    fails({ ...base, IDP_ISSUER: "https://notfleet.example.com/idp" }, /IDP_ISSUER: its host must be RP_ID/);
    expect(loadConfig({ ...base, IDP_ISSUER: "https://id.fleet.example.com/idp" }).idp?.issuer).toBe(
      "https://id.fleet.example.com/idp",
    );
  });

  it("are absent in external mode", () => {
    expect(loadConfig({ ...base, OIDC_ISSUER: "https://id.example.com" }).idp).toBeNull();
  });

  it("take an issuer on another origin, with the path /idp", () => {
    expect(
      loadConfig({ ...base, RP_ID: "example.com", IDP_ISSUER: "https://auth.example.com/idp" }).idp?.issuer,
    ).toBe("https://auth.example.com/idp");
  });

  it.each([
    "https://fleet.example.com/idp/",
    "https://fleet.example.com/",
    "https://fleet.example.com",
    "https://fleet.example.com/auth",
    "https://fleet.example.com/x/idp",
    "https://fleet.example.com/idp?x=1",
    "https://fleet.example.com/idp#x",
    "https://user:pw@fleet.example.com/idp",
    "http://fleet.example.net/idp",
    "ftp://fleet.example.com/idp",
    "not a url",
    // Not as a URL parser writes it: iss would not match the endpoints.
    "https://Fleet.example.com/idp",
    "https://FLEET.EXAMPLE.COM/idp",
    "https://fleet.example.com:443/idp",
    "http://localhost:80/idp",
    "https://fleet.example.com/./idp",
    "https://fleet.example.com/x/../idp",
    "https://fleet.example.com/%69dp",
    "https://fleet.example.com/IDP",
  ])("refuses the issuer %j", (value) => {
    fails({ ...base, IDP_ISSUER: value }, /^Invalid configuration: IDP_ISSUER: /);
  });

  it("allows plain http on a loopback host, or on the server's own http origin", () => {
    expect(
      loadConfig({ ...base, RP_ID: "localhost", IDP_ISSUER: "http://localhost:4000/idp" }).idp?.issuer,
    ).toBe("http://localhost:4000/idp");
    const lan = {
      ...base,
      PUBLIC_BASE_URL: "http://192.168.1.10:3000",
      RP_ID: "192.168.1.10",
    };
    expect(loadConfig(lan).idp?.issuer).toBe("http://192.168.1.10:3000/idp");
    fails({ ...lan, IDP_ISSUER: "http://192.168.1.11:3000/idp" }, /IDP_ISSUER/);
  });

  it("refuses a default issuer when PUBLIC_BASE_URL has a path", () => {
    fails(
      {
        ...base,
        PUBLIC_BASE_URL: "https://fleet.example.com/app",
        API_RESOURCE: "https://fleet.example.com",
      },
      /IDP_ISSUER/,
    );
  });

  it("refuses an API_RESOURCE that is not an origin in built-in mode too", () => {
    fails({ ...base, PUBLIC_BASE_URL: "https://fleet.example.com/app" }, /API_RESOURCE/);
  });

  it("take ES256", () => {
    expect(loadConfig({ ...base, IDP_SIGNING_ALG: "ES256" }).idp?.signingAlg).toBe("ES256");
  });

  it.each(["HS256", "none", "EdDSA", "rs256", "PS256"])("refuse the algorithm %j", (value) => {
    fails({ ...base, IDP_SIGNING_ALG: value }, /^Invalid configuration: IDP_SIGNING_ALG: /);
  });

  it("take an access-token lifetime from a minute to an hour", () => {
    expect(loadConfig({ ...base, IDP_ACCESS_TOKEN_TTL: "60" }).idp?.accessTokenTtlSeconds).toBe(60);
    expect(loadConfig({ ...base, IDP_ACCESS_TOKEN_TTL: "3600" }).idp?.accessTokenTtlSeconds).toBe(3600);
  });

  it.each(["59", "3601", "1.5", "-60", "15m", "86400"])("refuse the lifetime %j", (value) => {
    fails({ ...base, IDP_ACCESS_TOKEN_TTL: value }, /^Invalid configuration: IDP_ACCESS_TOKEN_TTL: /);
  });

  it("keep a clients file path as given", () => {
    expect(loadConfig({ ...base, IDP_CLIENTS_FILE: "/etc/olliefms/clients.json" }).idp?.clientsFile).toBe(
      "/etc/olliefms/clients.json",
    );
    fails({ ...base, IDP_CLIENTS_FILE: " /x" }, /IDP_CLIENTS_FILE/);
  });

  it.each(["IDP_DCR_ON", "IDP_ISSUER_URL", "IDP_ANYTHING"])("refuse the unknown name %s", (name) => {
    fails({ ...base, [name]: "x" }, new RegExp(`^Invalid configuration: ${name}: unknown setting`));
  });

  it("never quote the value", () => {
    try {
      loadConfig({ ...base, IDP_ISSUER: "https://secret-host.example.com/nope" });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain("secret-host");
    }
  });
});

describe("IDP_DCR and IDP_DCR_SCOPES", () => {
  it("are off by default, and on take the scopes as prefixed catalog names", () => {
    expect(loadConfig({ ...base, IDP_DCR: "off" }).idp?.dcr).toBeNull();
    expect(
      loadConfig({ ...base, IDP_DCR: "on", IDP_DCR_SCOPES: "trips:read, olliefms:stops:read  trips:read" })
        .idp?.dcr,
    ).toEqual({ scopes: ["olliefms:trips:read", "olliefms:stops:read"] });
  });

  it("refuse any other value, scopes without DCR, and DCR without scopes", () => {
    fails({ ...base, IDP_DCR: "yes" }, /^Invalid configuration: IDP_DCR: must be on or off/);
    fails(
      { ...base, IDP_DCR_SCOPES: "trips:read" },
      /^Invalid configuration: IDP_DCR_SCOPES: is set but IDP_DCR is not on/,
    );
    fails(
      { ...base, IDP_DCR: "off", IDP_DCR_SCOPES: "trips:read" },
      /IDP_DCR_SCOPES: is set but IDP_DCR is not on/,
    );
    fails({ ...base, IDP_DCR: "on" }, /^Invalid configuration: IDP_DCR_SCOPES: is required with IDP_DCR=on/);
    fails({ ...base, IDP_DCR: "on", IDP_DCR_SCOPES: " , " }, /IDP_DCR_SCOPES: is required with IDP_DCR=on/);
  });

  it("refuse a privileged, unknown, OpenID Connect, backlog or service-account-only name", () => {
    for (const name of [
      "system:admin",
      "devices:write",
      "webhooks:write",
      "olliefms:users:write",
      "nope:read",
      "openid",
      "trips:*",
      BACKLOG_SCOPE,
      "positions:write",
    ]) {
      fails(
        { ...base, IDP_DCR: "on", IDP_DCR_SCOPES: `trips:read ${name}` },
        /^Invalid configuration: IDP_DCR_SCOPES: /,
      );
    }
  });

  it("are refused in external mode", () => {
    const external = { ...base, OIDC_ISSUER: "https://id.example.com" };
    fails({ ...external, IDP_DCR: "on" }, /IDP_DCR: configures the built-in identity provider/);
    fails(
      { ...external, IDP_DCR_SCOPES: "trips:read" },
      /IDP_DCR_SCOPES: configures the built-in identity provider/,
    );
  });
});

describe("IDP_CIMD, IDP_CIMD_HOSTS and IDP_CIMD_SCOPES", () => {
  const on = { ...base, IDP_CIMD: "on" };

  it("are off by default; on alone allows any host and everything the user may do", () => {
    expect(loadConfig({ ...base, IDP_CIMD: "off" }).idp?.cimd).toBeNull();
    expect(loadConfig(on).idp?.cimd).toEqual({ hosts: null, scopes: null });
    expect(loadConfig({ ...on, IDP_CIMD_HOSTS: "*", IDP_CIMD_SCOPES: "*" }).idp?.cimd).toEqual({
      hosts: null,
      scopes: null,
    });
  });

  it("take host names and scopes", () => {
    expect(
      loadConfig({ ...on, IDP_CIMD_HOSTS: "Claude.ai, chatgpt.com claude.ai", IDP_CIMD_SCOPES: "trips:read" })
        .idp?.cimd,
    ).toEqual({ hosts: ["claude.ai", "chatgpt.com"], scopes: ["olliefms:trips:read"] });
    // A person's own agent may be let do what only an administrator does.
    expect(loadConfig({ ...on, IDP_CIMD_SCOPES: "system:admin" }).idp?.cimd?.scopes).toEqual([
      "olliefms:system:admin",
    ]);
  });

  it("refuse anything else", () => {
    fails({ ...base, IDP_CIMD: "yes" }, /IDP_CIMD: must be on or off/);
    fails({ ...base, IDP_CIMD_HOSTS: "claude.ai" }, /IDP_CIMD_HOSTS: is set but IDP_CIMD is not on/);
    fails({ ...base, IDP_CIMD_SCOPES: "*" }, /IDP_CIMD_SCOPES: is set but IDP_CIMD is not on/);
    for (const host of [
      "https://claude.ai",
      "claude.ai:443",
      "*.claude.ai",
      "claude.ai/x",
      "* claude.ai",
      ",",
    ]) {
      fails({ ...on, IDP_CIMD_HOSTS: host }, /IDP_CIMD_HOSTS: /);
    }
    for (const name of ["positions:write", "instance:read", "nope:read", "openid", "* trips:read"]) {
      fails({ ...on, IDP_CIMD_SCOPES: name }, /IDP_CIMD_SCOPES: /);
    }
    fails(
      { ...base, OIDC_ISSUER: "https://id.example.com", IDP_CIMD: "on" },
      /IDP_CIMD: configures the built-in/,
    );
  });
});
