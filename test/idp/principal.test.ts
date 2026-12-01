import { describe, expect, it } from "vitest";
import { principalFromUser } from "../../src/core/auth/principal.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { roleScopes } from "../../src/idp/roles.js";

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

  it("never turns a :self entitlement into a plain scope the session names", () => {
    const session = { id: "s1", scopes: [SCOPE.tripsRead, SCOPE.stopsWrite] };
    expect(principalFromUser(as(["driver"]), session, null).scopes).toEqual([]);
  });

  it("holds a repeated stored name once and stays narrowed", () => {
    const both = as([], [SCOPE.usersRead, SCOPE.usersWrite]);
    const session = { id: "s1", scopes: [SCOPE.usersRead, SCOPE.usersRead] };
    expect(principalFromUser(both, session, null)).toMatchObject({
      scopes: [SCOPE.usersRead],
      scopedDown: true,
    });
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
