import { describe, expect, it } from "vitest";
import { DEFAULT_SCOPE_PREFIX, fromWire, toWire } from "../../src/core/auth/prefix.js";
import { ALL_SCOPES, SCOPE } from "../../src/core/auth/scopes.js";

describe("scope prefix", () => {
  it("defaults to olliefms:", () => {
    expect(DEFAULT_SCOPE_PREFIX).toBe("olliefms:");
    expect(toWire(SCOPE.tripsReadSelf, DEFAULT_SCOPE_PREFIX)).toBe("olliefms:trips:read:self");
  });

  it("accepts a prefixed catalog name", () => {
    expect(fromWire("olliefms:trips:read", DEFAULT_SCOPE_PREFIX)).toBe(SCOPE.tripsRead);
  });

  it("ignores bare names, other namespaces, wildcards and unknown names", () => {
    for (const wire of [
      "trips:read",
      "openid",
      "profile",
      "other:trips:read",
      "olliefms:*",
      "olliefms:trips:*",
      "*",
      "olliefms:",
      "olliefms:loads:settle",
      "olliefms:toString",
      "olliefms:olliefms:trips:read",
      "OLLIEFMS:trips:read",
    ]) {
      expect(fromWire(wire, DEFAULT_SCOPE_PREFIX), wire).toBeNull();
    }
  });

  it("reads plain names under an empty prefix", () => {
    expect(toWire(SCOPE.tripsRead, "")).toBe("trips:read");
    expect(fromWire("trips:read", "")).toBe(SCOPE.tripsRead);
    for (const wire of ["olliefms:trips:read", "openid", "*", "trips:*", "__proto__"]) {
      expect(fromWire(wire, ""), wire).toBeNull();
    }
  });

  it("changes only the wire form when the prefix changes", () => {
    for (const prefix of [DEFAULT_SCOPE_PREFIX, "fleet.example-1_a:", ""]) {
      for (const scope of ALL_SCOPES) {
        expect(toWire(scope, prefix)).toBe(`${prefix}${scope}`);
        expect(fromWire(toWire(scope, prefix), prefix)).toBe(scope);
      }
    }
    expect(fromWire("olliefms:trips:read", "fleet:")).toBeNull();
  });
});
