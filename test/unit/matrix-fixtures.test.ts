// The multi-IdP matrix's fixtures, rendered without Docker on every PR: they
// are generated from the catalog and the bundles, so they cannot drift.
import { describe, expect, it } from "vitest";
import { ALL_WIRE, bundle, OFFERED, ROLES, wireBundle } from "../auth-matrix/idps/bundles.js";
import { selectedIdps } from "../auth-matrix/idps/harness.js";
import { AUTH_METHOD, grantedScopes, hydraClients } from "../auth-matrix/idps/hydra/fixture.js";
import { IMAGES, IMAGES_FOR, MATRIX_IDPS } from "../auth-matrix/idps/images.js";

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
      expect(name).not.toMatch(/:hos:/);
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
