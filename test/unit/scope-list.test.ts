import { describe, expect, it } from "vitest";
import { ALL_SCOPES, SCOPE, SCOPE_CATALOG } from "../../src/core/auth/scopes.js";
import { publishedScopes } from "../../src/system/scopeList.js";

describe("publishedScopes", () => {
  it("lists the catalog in order, in wire form", () => {
    const list = publishedScopes("fleet.test:");
    expect(list.map((s) => s.name)).toEqual(ALL_SCOPES.map((s) => `fleet.test:${s}`));
    expect(list.map((s) => s.description)).toEqual(ALL_SCOPES.map((s) => SCOPE_CATALOG[s].description));
  });

  it("reports a status and nothing about who holds a scope or when it arrives", () => {
    const list = publishedScopes("");
    const entry = (name: string) => list.find((s) => s.name === name);
    expect(entry(SCOPE.usersRead)).toEqual({
      name: SCOPE.usersRead,
      description: SCOPE_CATALOG[SCOPE.usersRead].description,
      status: "active",
    });
    expect(entry(SCOPE.checkCallsRead)?.status).toBe("active");
    expect(entry(SCOPE.expensesRead)?.status).toBe("active");
    expect(entry(SCOPE.maintenanceRead)?.status).toBe("active");
    expect(entry(SCOPE.revenueSettlementsRead)?.status).toBe("active");
    expect(entry(SCOPE.complianceWrite)?.status).toBe("active");
    expect(entry(SCOPE.scaleTicketsRead)?.status).toBe("reserved");
    expect(entry(SCOPE.hosRead)?.status).toBe("active");
    for (const item of list) expect(Object.keys(item)).toEqual(["name", "description", "status"]);
  });

  it("marks a backlog scope", () => {
    const catalog = { [SCOPE.usersRead]: { description: "later", reach: "all", backlog: true } } as const;
    expect(publishedScopes("p:", catalog)[0]?.status).toBe("backlog");
  });

  it("leaves out a retired scope", () => {
    const catalog = {
      [SCOPE.usersRead]: { description: "kept", reach: "all" },
      [SCOPE.usersWrite]: { description: "gone", reach: "all", retired: true },
    } as const;
    expect(publishedScopes("p:", catalog)).toEqual([
      { name: "p:users:read", description: "kept", status: "active" },
    ]);
  });
});
