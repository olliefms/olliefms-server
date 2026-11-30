import { describe, expect, it } from "vitest";
import { principalFromApiKey } from "../../src/auth/principal.js";
import { effectiveScopes, narrowRoles, ROLES, roleScopes } from "../../src/auth/roles.js";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import { ALL_SCOPES, isScope, SCOPE, SCOPE_CATALOG, type Scope } from "../../src/core/auth/scopes.js";

const bundles: Array<[string, readonly Scope[]]> = [
  ...ROLES.map((role): [string, readonly Scope[]] => [role, roleScopes(role)]),
  ["truck device", TRUCK_DEVICE_SCOPES],
];

const DISPATCHER: Scope[] = [
  "me:read",
  "me:write",
  "notifications:read",
  "notifications:write",
  "devices:read",
  "events:read",
  "loads:read",
  "loads:write",
  "loads:invoice",
  "loads:cancel",
  "rates:read",
  "rates:write",
  "customers:read",
  "customers:write",
  "trips:read",
  "trips:write",
  "stops:read",
  "stops:write",
  "check-calls:read",
  "check-calls:write",
  "drivers:read",
  "drivers:write",
  "assets:read",
  "assets:write",
  "positions:read",
  "facilities:read",
  "facilities:write",
  "terminals:read",
  "blobs:read",
  "blobs:write",
  "expenses:read",
  "expenses:write",
  "expenses:review",
  "maintenance:read",
  "maintenance:write",
  "compliance:read",
  "fuel:read",
  "fuel:write",
  "tolls:read",
  "tolls:write",
  "scale-tickets:read",
  "scale-tickets:write",
];

const DRIVER: Scope[] = [
  "trips:read",
  "stops:write",
  "check-calls:read",
  "check-calls:write",
  "blobs:read",
  "blobs:write",
  "expenses:read",
  "expenses:write",
  "notifications:read",
  "notifications:write",
  "me:read",
  "me:write",
];

const TRUCK: Scope[] = [
  "me:read",
  "trips:read:self",
  "stops:read:self",
  "stops:write:self",
  "check-calls:read:self",
  "check-calls:write:self",
  "positions:write:self",
  "blobs:read:self",
  "blobs:write:self",
];

// The driver bundle still holds plain forms, so these :self scopes have no
// holder until it moves to them. Remove this list with that change.
const AWAITING_DRIVER_SELF: Scope[] = [
  "driver-settlements:read:self",
  "expenses:read:self",
  "expenses:write:self",
  "fuel:read:self",
  "fuel:write:self",
  "tolls:read:self",
  "tolls:write:self",
  "scale-tickets:read:self",
  "scale-tickets:write:self",
];

const sorted = (scopes: readonly string[]) => [...scopes].sort();

describe("role bundles", () => {
  it.each(bundles)("%s names only catalog scopes, once each, with no wildcard", (_name, scopes) => {
    expect(scopes.filter((s) => !isScope(s))).toEqual([]);
    expect(scopes.filter((s) => s.includes("*"))).toEqual([]);
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it("owner holds every plain scope a person can hold", () => {
    const expected = ALL_SCOPES.filter(
      (s) => !s.endsWith(":self") && s !== SCOPE.positionsWrite && !s.startsWith("hos:"),
    );
    expect(roleScopes("owner")).toHaveLength(64);
    expect(sorted(roleScopes("owner"))).toEqual(sorted(expected));
  });

  it("fleet_manager is owner without system:admin", () => {
    expect(roleScopes("fleet_manager")).toHaveLength(63);
    expect(sorted(roleScopes("fleet_manager"))).toEqual(
      sorted(roleScopes("owner").filter((s) => s !== SCOPE.systemAdmin)),
    );
  });

  it("dispatcher holds the operational scopes and no :self scope", () => {
    expect(sorted(roleScopes("dispatcher"))).toEqual(sorted(DISPATCHER));
    expect(roleScopes("dispatcher").filter((s) => s.endsWith(":self"))).toEqual([]);
    expect(roleScopes("dispatcher")).not.toContain(SCOPE.devicesWrite);
  });

  it("driver bundle is fixed", () => {
    expect(sorted(roleScopes("driver"))).toEqual(sorted(DRIVER));
  });

  it("truck device bundle is fixed", () => {
    expect(TRUCK_DEVICE_SCOPES).toHaveLength(9);
    expect(sorted(TRUCK_DEVICE_SCOPES)).toEqual(sorted(TRUCK));
  });

  it("places every grantable scope in a bundle and no other scope", () => {
    const held = new Set(bundles.flatMap(([, scopes]) => [...scopes]));
    const ungrantable = ALL_SCOPES.filter((s) => {
      const def = SCOPE_CATALOG[s];
      return def.backlog || def.heldByNone || def.serviceAccountsOnly;
    });
    expect(ungrantable.filter((s) => held.has(s))).toEqual([]);
    expect(sorted(ALL_SCOPES.filter((s) => !held.has(s)))).toEqual(
      sorted([...ungrantable, ...AWAITING_DRIVER_SELF]),
    );
  });

  it("returns a copy a caller cannot widen", () => {
    roleScopes("driver").push(SCOPE.systemAdmin);
    expect(roleScopes("driver")).not.toContain(SCOPE.systemAdmin);
  });
});

describe("effectiveScopes", () => {
  it("unions roles and extras without duplicates", () => {
    const s = effectiveScopes(["dispatcher", "driver"], [SCOPE.usersRead, SCOPE.tripsRead]);
    expect(sorted(s)).toEqual(sorted([...DISPATCHER, "users:read"]));
  });

  it("drops stored wildcards and unknown names without expanding them", () => {
    const stored = ["*", "assets:*", "users:*", "loads:settle", "toString", "olliefms:users:read"];
    expect(effectiveScopes([], stored)).toEqual([]);
    expect(sorted(effectiveScopes(["driver"], stored))).toEqual(sorted(DRIVER));
  });
});

describe("stored wildcards", () => {
  const owner = { id: "u1", roles: ["owner"], extraScopes: ["*", "users:*"], status: "active" };

  it("grant a stored * key nothing, even for an owner", () => {
    const p = principalFromApiKey(owner, "key1", ["*"], null);
    expect(p.scopes).toEqual([]);
    expect(p.scopedDown).toBe(true);
  });

  it("grant x:* nothing as a key scope or an extra scope", () => {
    expect(principalFromApiKey(owner, "key1", ["users:*"], null).scopes).toEqual([]);
    const driver = { ...owner, roles: ["driver"], extraScopes: ["users:*"] };
    expect(principalFromApiKey(driver, "key1", ["users:read"], null).scopes).toEqual([]);
    expect(sorted(principalFromApiKey(driver, "key1", null, null).scopes)).toEqual(sorted(DRIVER));
  });
});

describe("narrowRoles", () => {
  it("accepts subsets and rejects escalation", () => {
    expect(narrowRoles(["owner", "driver"], ["driver"])).toEqual(["driver"]);
    expect(narrowRoles(["owner", "driver"], undefined)).toEqual(["owner", "driver"]);
    expect(narrowRoles(["driver"], ["owner"])).toEqual({ deny: "role_not_held" });
    expect(narrowRoles(["driver"], [])).toEqual({ deny: "empty_roles" });
  });
});
