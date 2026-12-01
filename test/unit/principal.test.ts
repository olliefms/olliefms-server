import { describe, expect, it } from "vitest";
import { principalFromApiKey, principalFromUser } from "../../src/auth/principal.js";

const user = { id: "u1", roles: ["owner", "driver"], extraScopes: [], status: "active" };

describe("principalFromUser", () => {
  it("uses all roles when the session is not narrowed", () => {
    const p = principalFromUser(user, { id: "s1", roles: null }, null);
    expect(p).toMatchObject({ kind: "user", roles: ["owner", "driver"], scopedDown: false });
    if (p.kind !== "user") throw new Error("expected user");
    expect(p.scopes).toContain("system:admin");
  });
  it("narrows to session roles", () => {
    const p = principalFromUser(user, { id: "s1", roles: ["driver"] }, "dp1");
    expect(p).toMatchObject({ kind: "user", roles: ["driver"], scopedDown: true, driverProfileId: "dp1" });
    if (p.kind !== "user") throw new Error("expected user");
    expect(p.scopes).not.toContain("system:admin");
  });
  it("intersects session roles with the user's current roles", () => {
    const demoted = { ...user, roles: ["driver"] };
    const p = principalFromUser(demoted, { id: "s1", roles: ["owner", "driver"] }, null);
    expect(p).toMatchObject({ kind: "user", roles: ["driver"] });
  });
  it("resolves to anonymous when the intersection is empty", () => {
    const demoted = { ...user, roles: ["driver"] };
    const p = principalFromUser(demoted, { id: "s1", roles: ["owner"] }, null);
    expect(p).toEqual({ kind: "anonymous" });
  });
});

describe("principalFromApiKey", () => {
  it("bounds narrowed scopes by the owner's current scopes", () => {
    const demotedOwner = { ...user, roles: ["driver"], extraScopes: [] };
    const p = principalFromApiKey(demotedOwner, "key1", ["trips:read", "users:write"], null);
    expect(p.scopes).toContain("trips:read");
    expect(p.scopes).not.toContain("users:write");
  });
  it("falls back to the owner's current scopes when unnarrowed", () => {
    const demotedOwner = { ...user, roles: ["driver"], extraScopes: [] };
    const p = principalFromApiKey(demotedOwner, "key1", null, null);
    expect(p.scopes).not.toContain("system:admin");
    expect(p.scopes).toContain("trips:read");
  });
});
