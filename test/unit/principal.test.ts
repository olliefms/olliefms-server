import { describe, expect, it } from "vitest";
import { principalFromUser } from "../../src/auth/principal.js";

const user = { id: "u1", roles: ["owner", "driver"], extraScopes: [], status: "active", tokenVersion: 0 };

describe("principalFromUser", () => {
  it("uses all roles when the session is not narrowed", () => {
    const p = principalFromUser(user, { id: "s1", roles: null }, null);
    expect(p).toMatchObject({ kind: "user", roles: ["owner", "driver"], scopedDown: false });
    expect(p.scopes).toContain("*");
  });
  it("narrows to session roles", () => {
    const p = principalFromUser(user, { id: "s1", roles: ["driver"] }, "dp1");
    expect(p).toMatchObject({ kind: "user", roles: ["driver"], scopedDown: true, driverProfileId: "dp1" });
    expect(p.scopes).not.toContain("*");
  });
});
