import { beforeEach, describe, expect, it } from "vitest";
import { capabilityName, listActions, mcpDescriptors, resetRegistry } from "../../src/actions/registry.js";
import { registerWidgetActions } from "../helpers/widgets.js";

describe("action registry", () => {
  beforeEach(() => {
    resetRegistry();
    registerWidgetActions();
  });
  it("lists registered actions with capability names", () => {
    const [a] = listActions();
    expect(a).toBeDefined();
    if (!a) return;
    expect(capabilityName(a)).toBe("widgets.poke");
    expect(a.scope).toBe("maintenance:delete");
  });
  it("rejects duplicate registration", () => {
    expect(() => registerWidgetActions()).toThrow(/already registered/);
  });
  it("exports MCP descriptors with aliases and an input JSON schema", () => {
    const [d] = mcpDescriptors("olliefms:");
    expect(d).toMatchObject({
      name: "poke_widget",
      capability: "widgets.poke",
      scope: "olliefms:maintenance:delete",
      aliases: ["widget_poke"],
      path: "/v1/widgets/{id}/poke",
    });
    expect(d).toBeDefined();
    if (!d) return;
    expect(d.inputSchema).toMatchObject({ type: "object" });
  });
});
