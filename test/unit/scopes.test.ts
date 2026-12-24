import { describe, expect, it } from "vitest";
import { DEFAULT_SCOPE_PREFIX, toWire } from "../../src/core/auth/prefix.js";
import { ALL_SCOPES, hasScope, isScope, SCOPE, SCOPE_CATALOG } from "../../src/core/auth/scopes.js";

const NAME = /^[a-z0-9][a-z0-9:._-]*$/;

describe("scope catalog", () => {
  it("holds exactly 93 names, each declared once", () => {
    expect(ALL_SCOPES).toHaveLength(93);
    expect(new Set(ALL_SCOPES).size).toBe(93);
    expect(Object.values(SCOPE).sort()).toEqual([...ALL_SCOPES].sort());
    expect(Object.keys(SCOPE_CATALOG)).toEqual(ALL_SCOPES);
  });

  it("cannot be changed at run time, entries included", () => {
    expect(Object.isFrozen(SCOPE_CATALOG)).toBe(true);
    expect(ALL_SCOPES.filter((s) => !Object.isFrozen(SCOPE_CATALOG[s]))).toEqual([]);
  });

  it("uses names an exact-match identity provider can register, short and prefixed", () => {
    for (const scope of ALL_SCOPES) {
      expect(scope).toMatch(NAME);
      expect(toWire(scope, DEFAULT_SCOPE_PREFIX)).toMatch(NAME);
    }
  });

  it("gives every :self name a plain sibling", () => {
    const own = ALL_SCOPES.filter((s) => s.split(":").includes("self"));
    expect(own).toHaveLength(20);
    for (const scope of own) {
      expect(scope).toMatch(/^[a-z0-9-]+:[a-z0-9-]+:self$/);
      expect(isScope(scope.slice(0, -":self".length)), scope).toBe(true);
    }
  });

  it("describes every scope on one line", () => {
    for (const scope of ALL_SCOPES) {
      const { description } = SCOPE_CATALOG[scope];
      expect(description.length, scope).toBeGreaterThan(0);
      expect(description, scope).not.toMatch(/[\n|]/);
    }
  });

  it("leaves out the removed names and every wildcard", () => {
    for (const name of [
      "apikeys:write:self",
      "devices:write:self",
      "loads:settle",
      "fuel:read",
      "tolls:write:self",
      "*",
      "loads:*",
    ]) {
      expect(isScope(name), name).toBe(false);
    }
  });

  it("flags the backlog, service-account-only and held-by-nobody scopes", () => {
    const flagged = (flag: "backlog" | "serviceAccountsOnly" | "heldByNone" | "retired" | "operatorOnly") =>
      ALL_SCOPES.filter((s) => SCOPE_CATALOG[s][flag]);
    expect(flagged("backlog")).toEqual([]);
    expect(flagged("serviceAccountsOnly")).toEqual(["positions:write"]);
    expect(flagged("operatorOnly")).toEqual([
      "instance:read",
      "instance:provision",
      "instance:support",
      "instance:write",
    ]);
    expect(flagged("heldByNone")).toEqual([]);
    expect(flagged("retired")).toEqual([]);
    for (const scope of flagged("backlog")) expect(SCOPE_CATALOG[scope].reserved).toBeUndefined();
  });

  it("reserves each unrouted scope for the change that first enforces it", () => {
    const expected: Array<[RegExp, string | undefined]> = [
      [/^system:admin$/, undefined],
      [/^company:(export|import)$/, undefined],
      [/^instance:/, undefined],
      [/^users:/, undefined],
      [/^me:read$/, undefined],
      [/^me:write$/, undefined],
      [/^notifications:/, undefined],
      [/^devices:/, undefined],
      [/^events:read$/, undefined],
      [/^webhooks:/, undefined],
      [/^(loads:|rates:|customers:)/, undefined],
      [/^pay:/, undefined],
      [/^revenue-settlements:/, undefined],
      [/^driver-settlements:/, undefined],
      [/^(trips|stops):/, undefined],
      [/^(check-calls|positions):/, undefined],
      [/^(drivers|assets):/, undefined],
      [/^(facilities|terminals):/, undefined],
      [/^blobs:/, undefined],
      [/^expenses:/, undefined],
      [/^maintenance:/, undefined],
      [/^compliance:/, undefined],
      [/^ifta:/, undefined],
      [/^accounting:/, undefined],
      [/^hos:/, undefined],
      [/^scale-tickets:/, undefined],
    ];
    for (const scope of ALL_SCOPES) {
      const matches = expected.filter(([pattern]) => pattern.test(scope));
      expect(matches, scope).toHaveLength(1);
      expect(SCOPE_CATALOG[scope].reserved, scope).toBe(matches[0]?.[1]);
    }
  });
});

describe("hasScope", () => {
  it("matches exactly, from any iterable", () => {
    expect(hasScope([SCOPE.tripsRead], SCOPE.tripsRead)).toBe(true);
    expect(hasScope(new Set([SCOPE.tripsRead]), SCOPE.tripsRead)).toBe(true);
    expect(hasScope([], SCOPE.tripsRead)).toBe(false);
    expect(hasScope([SCOPE.tripsRead], SCOPE.tripsWrite)).toBe(false);
  });

  it("expands no wildcard", () => {
    expect(hasScope(["*"], SCOPE.tripsRead)).toBe(false);
    expect(hasScope(["trips:*"], SCOPE.tripsRead)).toBe(false);
  });

  it("does not treat a plain scope and its :self form as each other", () => {
    expect(hasScope([SCOPE.tripsRead], SCOPE.tripsReadSelf)).toBe(false);
    expect(hasScope([SCOPE.tripsReadSelf], SCOPE.tripsRead)).toBe(false);
  });
});

describe("isScope", () => {
  it("rejects prototype keys", () => {
    for (const name of ["toString", "__proto__", "constructor", "hasOwnProperty", "valueOf", ""]) {
      expect(isScope(name), name).toBe(false);
    }
  });
});
