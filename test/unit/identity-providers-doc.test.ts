import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUNDLES_END, BUNDLES_START, renderBundles, withBundles } from "../../scripts/emit-scopes.js";
import { toWire } from "../../src/core/auth/prefix.js";
import { roleScopes } from "../../src/idp/roles.js";

const doc = () => readFileSync(new URL("../../docs/identity-providers.md", import.meta.url), "utf8");

describe("docs/identity-providers.md", () => {
  it("carries the generator's role bundles", () => {
    expect(withBundles(doc())).toBe(doc());
    expect(doc()).toContain(renderBundles());
  });

  it("lists each role's bundle in full, prefixed, ready to paste", () => {
    const block = renderBundles();
    expect(block.startsWith(BUNDLES_START)).toBe(true);
    expect(block.endsWith(BUNDLES_END)).toBe(true);
    for (const role of ["owner", "fleet_manager", "dispatcher", "billing", "safety", "driver"]) {
      const line = roleScopes(role)
        .map((scope) => toWire(scope, "olliefms:"))
        .join(" ");
      expect(block).toContain(`#### ${role} (${roleScopes(role).length} scopes)`);
      expect(block).toContain(`\`\`\`text\n${line}\n\`\`\``);
    }
    expect(block).not.toContain("*");
  });

  it("says which recipes are untested", () => {
    expect(doc()).toContain("### Auth0 (untested recipe)");
    expect(doc()).toContain("### Microsoft Entra ID (untested recipe; confirm each point)");
  });
});
