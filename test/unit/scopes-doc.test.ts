import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderScopesDoc } from "../../scripts/emit-scopes.js";
import { ALL_SCOPES } from "../../src/core/auth/scopes.js";

describe("docs/scopes.md", () => {
  it("matches the generator output", () => {
    expect(readFileSync(new URL("../../docs/scopes.md", import.meta.url), "utf8")).toBe(renderScopesDoc());
  });

  it("explains the holder statuses", () => {
    const legend = renderScopesDoc().split("| Scope |")[0];
    expect(legend).toContain("`service accounts only` means");
    expect(legend).toContain("`held by nobody` means");
  });

  it("has one row per catalog scope with its bundles and status", () => {
    const doc = renderScopesDoc();
    const rows = doc.split("\n").filter((line) => line.startsWith("| `"));
    expect(rows).toHaveLength(ALL_SCOPES.length);
    const row = (scope: string) => rows.find((line) => line.startsWith(`| \`${scope}\` |`));
    expect(row("users:read")).toContain("| `olliefms:users:read` | all | O F | in use |");
    expect(row("me:read")).toContain("| own | O F D B S V T | in use |");
    expect(row("events:read")).toContain("| per-event | O F D B S | in use |");
    expect(row("positions:write")).toContain("| - | reserved: R23; service accounts only |");
    expect(row("loads:read:self")).toContain("| - | reserved: R22; held by nobody |");
    expect(row("hos:read")).toContain("| - | backlog |");
  });
});
