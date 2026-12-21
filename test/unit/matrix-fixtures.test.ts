// The multi-IdP matrix's fixtures, rendered without Docker on every PR: they
// are generated from the catalog and the bundles, so they cannot drift.
import { describe, expect, it } from "vitest";
import { SCOPE_CATALOG } from "../../src/core/auth/scopes.js";
import {
  authentikBlueprint,
  FILTER_EXPRESSION,
  groupScopes,
  toYaml,
} from "../auth-matrix/idps/authentik/blueprint.js";
import { ALL_WIRE, bundle, OFFERED, ROLES, wireBundle } from "../auth-matrix/idps/bundles.js";
import { dexConfig } from "../auth-matrix/idps/dex/config.js";
import { selectedIdps } from "../auth-matrix/idps/harness.js";
import { AUTH_METHOD, grantedScopes, hydraClients } from "../auth-matrix/idps/hydra/fixture.js";
import { IMAGES, IMAGES_FOR, MATRIX_IDPS } from "../auth-matrix/idps/images.js";
import { keycloakRealm } from "../auth-matrix/idps/keycloak/realm.js";

const WIRE = /^olliefms:[a-z0-9:._-]+$/;

describe("AUTH_MATRIX_IDPS", () => {
  it("selects nothing when unset or blank", () => {
    expect(selectedIdps(undefined).size).toBe(0);
    expect(selectedIdps("").size).toBe(0);
  });

  it("selects a list, or all", () => {
    expect([...selectedIdps("hydra, dex")]).toEqual(["hydra", "dex"]);
    expect([...selectedIdps("all")]).toEqual([...MATRIX_IDPS]);
  });

  it("refuses an unknown name rather than skipping it", () => {
    expect(() => selectedIdps("hydra,keycloack")).toThrow(/unknown IdPs: keycloack/);
  });
});

describe("matrix images", () => {
  it("are pinned by tag and digest", () => {
    for (const ref of Object.values(IMAGES)) expect(ref).toMatch(/^[^@\s]+:[^@:\s]+@sha256:[0-9a-f]{64}$/);
  });

  it("name every image each IdP needs", () => {
    for (const idp of MATRIX_IDPS) expect(IMAGES_FOR[idp].length).toBeGreaterThan(0);
  });
});

describe("matrix bundles", () => {
  it("offer every catalog scope in use, prefixed, and no wildcard or deferred name", () => {
    expect(ALL_WIRE.length).toBe(OFFERED.length);
    for (const name of ALL_WIRE) {
      expect(name).toMatch(WIRE);
      expect(name).not.toContain("*");
    }
    for (const [scope, def] of Object.entries(SCOPE_CATALOG)) {
      if (def.backlog || def.retired) expect(OFFERED).not.toContain(scope);
    }
    for (const scope of OFFERED) expect(scope).toMatch(/^[a-z0-9-]+(:[a-z0-9-]+)+$/);
  });

  it("are the built-in bundles, prefixed", () => {
    for (const role of ROLES) {
      expect(wireBundle(role)).toEqual(bundle(role).map((s) => `olliefms:${s}`));
      for (const name of wireBundle(role)) expect(ALL_WIRE).toContain(name);
    }
  });
});

// Every API scope name in a rendered fixture: wire form, from the catalog.
function expectWireNames(names: string[]) {
  const api = names.filter((n) => n.startsWith("olliefms:"));
  for (const name of api) {
    expect(name).toMatch(WIRE);
    expect(ALL_WIRE).toContain(name);
  }
  return api;
}

describe("Hydra fixture", () => {
  it("registers every offered scope on the web client, and each service's own list", () => {
    const clients = hydraClients();
    JSON.parse(JSON.stringify(clients));
    const web = clients.find((c) => c.client_id === "fleet-web");
    expect(expectWireNames(String(web?.scope).split(" "))).toEqual(ALL_WIRE);
    expect(web?.audience).toContain("http://localhost:3000");
    for (const id of ["svc-reports", "svc-admin"] as const) {
      const client = clients.find((c) => c.client_id === id);
      expect(client?.token_endpoint_auth_method).toBe(AUTH_METHOD[id]);
      expect(expectWireNames(String(client?.scope).split(" ")).length).toBeGreaterThan(0);
    }
  });

  it("consents to the requested scopes the user's role holds, and nothing else", () => {
    const asked = ["openid", "olliefms:trips:read:self", "olliefms:events:read", "olliefms:trips:read"];
    expect(grantedScopes("driver", asked)).toEqual(["openid", "olliefms:trips:read:self"]);
    expect(grantedScopes("dispatcher", asked)).toEqual([
      "openid",
      "olliefms:events:read",
      "olliefms:trips:read",
    ]);
    expect(grantedScopes("owner", wireBundle("owner"))).toEqual(wireBundle("owner"));
  });
});

describe("Keycloak realm", () => {
  type Realm = {
    clientScopes: Array<{ name: string }>;
    scopeMappings: Array<{ clientScope: string; roles: string[] }>;
    clients: Array<{ clientId: string; optionalClientScopes: string[]; defaultClientScopes: string[] }>;
  };
  const realm = JSON.parse(JSON.stringify(keycloakRealm())) as Realm;

  it("has a client scope for every offered scope, and the web client may ask for each", () => {
    const names = realm.clientScopes.map((s) => s.name);
    expect(expectWireNames(names)).toEqual(ALL_WIRE);
    const web = realm.clients.find((c) => c.clientId === "fleet-web");
    expect(expectWireNames(web?.optionalClientScopes ?? [])).toEqual(ALL_WIRE);
    expect(web?.defaultClientScopes).toContain("olliefms-audience");
  });

  it("maps each scope to exactly the roles whose bundle holds it", () => {
    expect(realm.scopeMappings.map((m) => m.clientScope)).toEqual(ALL_WIRE);
    for (const role of ROLES) {
      const granted = realm.scopeMappings.filter((m) => m.roles.includes(role)).map((m) => m.clientScope);
      expect(granted).toEqual(wireBundle(role));
    }
    // Every API client scope is restricted: one with no mapping would apply to anyone.
    for (const mapping of realm.scopeMappings) expect(mapping.roles.length).toBeGreaterThan(0);
  });
});

describe("Dex config", () => {
  it("names no API scope", () => {
    const text = dexConfig("http://127.0.0.1:5556/dex");
    expect(text).not.toContain("olliefms:");
    expect(text).toContain("issuer: http://127.0.0.1:5556/dex");
  });
});

describe("Authentik blueprint", () => {
  type Entry = { model: string; identifiers: Record<string, unknown>; attrs: Record<string, unknown> };
  const entries = authentikBlueprint().entries as Entry[];

  it("gives each role group its bundle", () => {
    for (const role of ROLES) expect(groupScopes()[role]).toEqual(wireBundle(role));
    const groups = entries.filter((e) => e.model === "authentik_core.group");
    for (const group of groups) {
      const scopes = (group.attrs.attributes as { olliefms_scopes: string[] }).olliefms_scopes;
      expectWireNames(scopes);
    }
  });

  it("filters every API scope by the user's bundles", () => {
    const mappings = entries.filter((e) => e.model === "authentik_providers_oauth2.scopemapping");
    const api = mappings.filter((m) => String(m.attrs.scope_name).startsWith("olliefms:"));
    expect(expectWireNames(api.map((m) => String(m.attrs.scope_name)))).toEqual(ALL_WIRE);
    for (const mapping of api) expect(mapping.attrs.expression).toBe(FILTER_EXPRESSION);
  });

  it("names a signing key, so tokens are not HS256", () => {
    const provider = entries.find((e) => e.model === "authentik_providers_oauth2.oauth2provider");
    expect(provider?.attrs.signing_key).toBeDefined();
    expect(toYaml(authentikBlueprint())).toContain(
      'signing_key: !Find ["authentik_crypto.certificatekeypair",["name","authentik Self-signed Certificate"]]',
    );
  });

  it("renders as block YAML with tags and literal expressions", () => {
    const yaml = toYaml(authentikBlueprint());
    expect(yaml.startsWith("version: 1\nmetadata:\n")).toBe(true);
    expect(yaml).toContain("expression: |\n");
    expect(yaml).not.toContain("[object Object]");
  });
});
