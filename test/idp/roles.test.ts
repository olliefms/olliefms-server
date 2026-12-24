import { describe, expect, it } from "vitest";
import { TRUCK_DEVICE_SCOPES } from "../../src/core/auth/deviceScopes.js";
import { ALL_SCOPES, isScope, SCOPE, SCOPE_CATALOG, type Scope } from "../../src/core/auth/scopes.js";
import { entitledScopes, ROLES, roleScopes } from "../../src/idp/roles.js";

const bundles: Array<[string, readonly Scope[]]> = [
  ...ROLES.map((role): [string, readonly Scope[]] => [role, roleScopes(role)]),
  ["truck device", TRUCK_DEVICE_SCOPES],
];

const DISPATCHER: Scope[] = [
  "me:read",
  "me:write",
  "notifications:read",
  "notifications:write",
  "webhooks:read",
  "webhooks:write",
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
  "hos:read",
  "hos:write",
  "compliance:read",
  "scale-tickets:read",
  "scale-tickets:write",
];

const BILLING: Scope[] = [
  "me:read",
  "me:write",
  "notifications:read",
  "notifications:write",
  "webhooks:read",
  "webhooks:write",
  "events:read",
  "loads:read",
  "loads:invoice",
  "rates:read",
  "rates:write",
  "customers:read",
  "customers:write",
  "revenue-settlements:read",
  "revenue-settlements:write",
  "trips:read",
  "stops:read",
  "facilities:read",
  "terminals:read",
  "blobs:read",
  "blobs:write",
  "expenses:read",
  "driver-settlements:read",
  "driver-settlements:write",
  "ifta:read",
  "ifta:write",
  "accounting:read",
  "accounting:write",
];

const SAFETY: Scope[] = [
  "me:read",
  "me:write",
  "notifications:read",
  "notifications:write",
  "webhooks:read",
  "webhooks:write",
  "events:read",
  "devices:read",
  "drivers:read",
  "drivers:write",
  "assets:read",
  "assets:write",
  "compliance:read",
  "compliance:write",
  "ifta:read",
  "ifta:write",
  "maintenance:read",
  "maintenance:write",
  "hos:read",
  "hos:write",
  "scale-tickets:read",
  "scale-tickets:write",
  "facilities:read",
  "terminals:read",
  "blobs:read",
  "blobs:write",
];

const DRIVER: Scope[] = [
  "me:read",
  "me:write",
  "notifications:read",
  "notifications:write",
  "webhooks:read",
  "webhooks:write",
  "loads:read:self",
  "driver-settlements:read:self",
  "trips:read:self",
  "stops:read:self",
  "stops:write:self",
  "check-calls:read:self",
  "check-calls:write:self",
  "assets:write:self",
  "positions:read:self",
  "positions:write:self",
  "blobs:read:self",
  "blobs:write:self",
  "expenses:read:self",
  "expenses:write:self",
  "maintenance:read:self",
  "maintenance:write:self",
  "hos:read:self",
  "hos:write:self",
  "scale-tickets:read:self",
  "scale-tickets:write:self",
];

const TRUCK: Scope[] = [
  "me:read",
  "loads:read:self",
  "trips:read:self",
  "stops:read:self",
  "stops:write:self",
  "check-calls:read:self",
  "check-calls:write:self",
  "assets:write:self",
  "positions:write:self",
  "blobs:read:self",
  "blobs:write:self",
  "maintenance:read:self",
  "maintenance:write:self",
  "hos:read:self",
  "hos:write:self",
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

  // A scope added to the catalog and not to the owner list fails here.
  it("owner holds every scope a person can hold, :self forms included", () => {
    // The server operator's are no company role's (docs/operations/operator-access.md).
    const withheld: Scope[] = [
      "positions:write",
      "instance:read",
      "instance:provision",
      "instance:support",
      "instance:write",
    ];
    const expected = ALL_SCOPES.filter((s) => !withheld.includes(s));
    expect(roleScopes("owner")).toHaveLength(88);
    expect(sorted(roleScopes("owner"))).toEqual(sorted(expected));
  });

  it("fleet_manager is owner without system:admin, company:export and company:import", () => {
    expect(roleScopes("fleet_manager")).toHaveLength(85);
    expect(sorted(roleScopes("fleet_manager"))).toEqual(
      sorted(
        roleScopes("owner").filter(
          (s) => s !== SCOPE.systemAdmin && s !== SCOPE.companyExport && s !== SCOPE.companyImport,
        ),
      ),
    );
  });

  it("dispatcher holds the operational scopes and no :self scope", () => {
    expect(sorted(roleScopes("dispatcher"))).toEqual(sorted(DISPATCHER));
    expect(roleScopes("dispatcher").filter((s) => s.endsWith(":self"))).toEqual([]);
    expect(roleScopes("dispatcher")).not.toContain(SCOPE.devicesWrite);
  });

  it("billing invoices loads, keeps customers and settles drivers, with no load write, pay, driver or asset scope", () => {
    expect(sorted(roleScopes("billing"))).toEqual(sorted(BILLING));
    for (const s of [
      SCOPE.loadsWrite,
      SCOPE.loadsCancel,
      SCOPE.payRead,
      SCOPE.driversRead,
      SCOPE.assetsRead,
    ]) {
      expect(roleScopes("billing")).not.toContain(s);
    }
  });

  it("safety keeps drivers, equipment and compliance, with no load, rate or pay scope", () => {
    expect(sorted(roleScopes("safety"))).toEqual(sorted(SAFETY));
    for (const s of [SCOPE.loadsRead, SCOPE.ratesRead, SCOPE.payRead, SCOPE.driversDelete]) {
      expect(roleScopes("safety")).not.toContain(s);
    }
  });

  // A fleet manager can make and change either kind of account (dominance).
  it.each(["billing", "safety", "dispatcher"] as const)(
    "fleet_manager covers %s, with no :self scope",
    (role) => {
      expect(roleScopes(role).filter((s) => !roleScopes("fleet_manager").includes(s))).toEqual([]);
      expect(roleScopes(role).filter((s) => s.endsWith(":self"))).toEqual([]);
    },
  );

  it("driver bundle is fixed", () => {
    expect(roleScopes("driver")).toHaveLength(26);
    expect(sorted(roleScopes("driver"))).toEqual(sorted(DRIVER));
  });

  // Only me, notifications and webhooks, which are always the caller's own, lack the :self suffix.
  it("driver holds no plain domain scope", () => {
    const plain = roleScopes("driver").filter((s) => !s.endsWith(":self"));
    expect(plain.filter((s) => !/^(me|notifications|webhooks):/.test(s))).toEqual([]);
  });

  it.each(["admin", "Driver", "toString", "__proto__", ""])("gives the unknown role %j nothing", (role) => {
    expect(roleScopes(role)).toEqual([]);
    expect(entitledScopes([role], [])).toEqual([]);
  });

  it("truck device bundle is fixed", () => {
    expect(TRUCK_DEVICE_SCOPES).toHaveLength(17);
    expect(sorted(TRUCK_DEVICE_SCOPES)).toEqual(sorted(TRUCK));
  });

  // Enrolling a truck device needs the enroller to hold everything the device will.
  it.each(["owner", "fleet_manager"] as const)("%s holds the whole truck device bundle", (role) => {
    expect(TRUCK_DEVICE_SCOPES.filter((s) => !roleScopes(role).includes(s))).toEqual([]);
  });

  it("places every grantable scope in a bundle and no other scope", () => {
    const held = new Set(bundles.flatMap(([, scopes]) => [...scopes]));
    const ungrantable = ALL_SCOPES.filter((s) => {
      const def = SCOPE_CATALOG[s];
      return def.backlog || def.heldByNone || def.serviceAccountsOnly || def.operatorOnly;
    });
    expect(ungrantable.filter((s) => held.has(s))).toEqual([]);
    expect(sorted(ALL_SCOPES.filter((s) => !held.has(s)))).toEqual(sorted(ungrantable));
  });

  it("returns a copy a caller cannot widen", () => {
    roleScopes("driver").push(SCOPE.systemAdmin);
    expect(roleScopes("driver")).not.toContain(SCOPE.systemAdmin);
  });
});

describe("entitledScopes", () => {
  it("unions roles and extras without duplicates", () => {
    const s = entitledScopes(["dispatcher", "driver"], [SCOPE.usersRead, SCOPE.tripsRead]);
    expect(sorted(s)).toEqual(sorted([...new Set([...DISPATCHER, ...DRIVER, "users:read"])]));
  });

  it("drops stored wildcards and unknown names without expanding them", () => {
    const stored = ["*", "assets:*", "users:*", "loads:settle", "toString", "olliefms:users:read"];
    expect(entitledScopes([], stored)).toEqual([]);
    expect(sorted(entitledScopes(["driver"], stored))).toEqual(sorted(DRIVER));
  });
});

describe("entitledScopes and unknown names", () => {
  it("grants nothing for a role name it does not know, nor for a stored wildcard extra", () => {
    expect(entitledScopes(["admin", "toString", "Driver"], [])).toEqual([]);
    expect(sorted(entitledScopes(["driver"], ["users:*", "*"]))).toEqual(sorted(DRIVER));
  });
});
