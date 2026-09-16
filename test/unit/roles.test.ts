import { describe, expect, it } from "vitest";
import { effectiveScopes, hasScope, narrowRoles, roleScopes } from "../../src/auth/roles.js";

describe("roles", () => {
  it("owner and fleet_manager are superusers", () => {
    expect(roleScopes("owner")).toEqual(["*"]);
    expect(roleScopes("fleet_manager")).toEqual(["*"]);
  });
  it("dispatcher cannot manage users or settle loads", () => {
    const s = roleScopes("dispatcher");
    expect(hasScope(s, "trips:write")).toBe(true);
    expect(hasScope(s, "users:read")).toBe(false);
    expect(hasScope(s, "loads:settle")).toBe(false);
    expect(hasScope(s, "assets:delete")).toBe(false);
  });
  it("driver bundle is fixed", () => {
    const s = roleScopes("driver");
    expect(hasScope(s, "trips:read")).toBe(true);
    expect(hasScope(s, "check-calls:write")).toBe(true);
    expect(hasScope(s, "trips:write")).toBe(false);
  });
  it("effective scopes union roles and extras", () => {
    const s = effectiveScopes(["dispatcher", "driver"], ["loads:settle"]);
    expect(hasScope(s, "loads:settle")).toBe(true);
    expect(hasScope(s, "me:read")).toBe(true);
  });
  it("wildcards match", () => {
    expect(hasScope(["assets:*"], "assets:couple")).toBe(true);
    expect(hasScope(["*"], "anything:at-all")).toBe(true);
  });
  it("narrowRoles accepts subsets and rejects escalation", () => {
    expect(narrowRoles(["owner", "driver"], ["driver"])).toEqual(["driver"]);
    expect(narrowRoles(["owner", "driver"], undefined)).toEqual(["owner", "driver"]);
    expect(narrowRoles(["driver"], ["owner"])).toEqual({ deny: "role_not_held" });
    expect(narrowRoles(["driver"], [])).toEqual({ deny: "empty_roles" });
  });
});
