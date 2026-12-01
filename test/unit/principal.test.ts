import { describe, expect, it } from "vitest";
import { principalFromApiKey, principalFromUser } from "../../src/auth/principal.js";
import { roleScopes } from "../../src/auth/roles.js";
import { SCOPE } from "../../src/core/auth/scopes.js";

const user = {
  id: "u1",
  principalId: "p1",
  displayName: "Una",
  roles: ["owner", "driver"],
  extraScopes: [],
};
const as = (roles: string[], extraScopes: string[] = []) => ({ ...user, roles, extraScopes });
const sorted = (scopes: readonly string[]) => [...scopes].sort();
const entitled = (...roles: Array<Parameters<typeof roleScopes>[0]>) =>
  sorted([...new Set(roles.flatMap((r) => roleScopes(r)))]);

describe("principalFromUser", () => {
  it("holds the whole entitlement when the session is not narrowed, and no role", () => {
    const p = principalFromUser(user, { id: "s1", scopes: null }, null);
    expect(p).toMatchObject({ kind: "user", userId: "u1", sessionId: "s1", scopedDown: false });
    expect(p).toMatchObject({ principalId: "p1", label: "user", displayName: "Una" });
    expect(sorted(p.scopes)).toEqual(entitled("owner", "driver"));
    expect(p).not.toHaveProperty("roles");
  });

  it("adds catalog extra scopes and drops the rest", () => {
    const p = principalFromUser(
      as([], [SCOPE.usersRead, "users:*", "*", "made:up"]),
      { id: "s1", scopes: null },
      null,
    );
    expect(p.scopes).toEqual([SCOPE.usersRead]);
  });

  it("narrows to the session scopes", () => {
    const p = principalFromUser(user, { id: "s1", scopes: [SCOPE.tripsRead] }, "dp1");
    expect(p).toMatchObject({ scopes: [SCOPE.tripsRead], scopedDown: true, driverProfileId: "dp1" });
  });

  it("stays narrowed when the session names the whole entitlement", () => {
    const scopes = roleScopes("driver");
    const p = principalFromUser(as(["driver"]), { id: "s1", scopes }, null);
    expect(sorted(p.scopes)).toEqual(sorted(scopes));
    expect(p.scopedDown).toBe(true);
  });

  it("never exceeds the current entitlement after a demotion", () => {
    const session = { id: "s1", scopes: [SCOPE.usersWrite, SCOPE.tripsRead, SCOPE.meRead] };
    expect(sorted(principalFromUser(as(["dispatcher"]), session, null).scopes)).toEqual(
      sorted([SCOPE.tripsRead, SCOPE.meRead]),
    );
    // A driver holds trips:read:self only, which is not the plain scope the session asked for.
    expect(principalFromUser(as(["driver"]), session, null).scopes).toEqual([SCOPE.meRead]);
    expect(principalFromUser(as([]), session, null)).toMatchObject({ scopes: [], scopedDown: true });
  });

  it("keeps a :self session scope the plain entitlement covers, and does not widen it", () => {
    const p = principalFromUser(as(["dispatcher"]), { id: "s1", scopes: [SCOPE.stopsWriteSelf] }, null);
    expect(p.scopes).toEqual([SCOPE.stopsWriteSelf]);
  });

  it("drops a stored name outside the catalog, a made-up :self form included", () => {
    const scopes = ["me:read:self", "users:*", "*", "toString", SCOPE.meRead, SCOPE.meRead];
    const p = principalFromUser(user, { id: "s1", scopes }, null);
    expect(p.scopes).toEqual([SCOPE.meRead]);
  });

  it("resolves an empty session list as narrowed with nothing, never as unrestricted", () => {
    const p = principalFromUser(user, { id: "s1", scopes: [] }, null);
    expect(p).toMatchObject({ kind: "user", scopes: [], scopedDown: true });
  });

  it("is an authenticated user, not anonymous, with no roles", () => {
    const p = principalFromUser(as([]), { id: "s1", scopes: null }, null);
    expect(p).toMatchObject({ kind: "user", scopes: [], scopedDown: false });
  });

  it("grants nothing for a role name it does not know", () => {
    const p = principalFromUser(as(["admin", "toString", "Driver"]), { id: "s1", scopes: null }, null);
    expect(p.scopes).toEqual([]);
  });
});

describe("principalFromApiKey", () => {
  it("bounds the stored scopes by the owner's current entitlement", () => {
    const p = principalFromApiKey(as(["driver"]), "k1", [SCOPE.tripsReadSelf, SCOPE.usersWrite], null);
    expect(p).toMatchObject({ kind: "apikey", scopes: [SCOPE.tripsReadSelf], scopedDown: true });
    expect(p).toMatchObject({ principalId: "p1", label: "user", displayName: "Una", userId: "u1" });
    expect(p).not.toHaveProperty("roles");
  });

  it("keeps a stored :self scope the owner's plain scope covers", () => {
    const p = principalFromApiKey(as(["dispatcher"]), "k1", [SCOPE.stopsWriteSelf], null);
    expect(p.scopes).toEqual([SCOPE.stopsWriteSelf]);
  });

  it("never turns a :self entitlement into a stored plain scope", () => {
    const stored = [SCOPE.tripsRead, SCOPE.stopsWrite];
    expect(principalFromApiKey(as(["driver"]), "k1", stored, null).scopes).toEqual([]);
  });

  it("drops a stored name outside the catalog, a made-up :self form included", () => {
    expect(principalFromApiKey(user, "k1", ["me:read:self", "*"], null).scopes).toEqual([]);
  });

  it("falls back to the owner's current entitlement when unnarrowed", () => {
    const p = principalFromApiKey(as(["driver"]), "k1", null, null);
    expect(sorted(p.scopes)).toEqual(entitled("driver"));
    expect(p.scopedDown).toBe(false);
  });

  it("is scopedDown when a repeated stored name matches the owner's count", () => {
    const p = principalFromApiKey(
      as([], [SCOPE.usersRead, SCOPE.usersWrite]),
      "k1",
      [SCOPE.usersRead, SCOPE.usersRead],
      null,
    );
    expect(p).toMatchObject({ scopes: [SCOPE.usersRead], scopedDown: true });
  });

  it("is an authenticated key with no scopes when its owner has none", () => {
    expect(principalFromApiKey(as([]), "k1", null, null)).toMatchObject({ kind: "apikey", scopes: [] });
  });
});
