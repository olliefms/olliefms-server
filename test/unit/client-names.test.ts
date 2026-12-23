import { describe, expect, it } from "vitest";
import { clientLabel } from "../../src/idp/clientNames.js";

const ADDRESS = "https://claude.ai/oauth/mcp-oauth-client-metadata";

describe("a program's name in the event history", () => {
  it("stands alone only when an administrator gave it", () => {
    expect(clientLabel("abc", { kind: "interactive", name: "OllieFMS app" })).toBe("OllieFMS app");
    expect(clientLabel("abc", { kind: "service", name: "Telematics" })).toBe("Telematics");
  });

  it("carries what the program could not choose when it named itself", () => {
    expect(clientLabel(ADDRESS, { kind: "metadata", name: "Claude" })).toBe("Claude (claude.ai)");
    expect(clientLabel("https://evil.example/c", { kind: "metadata", name: "OllieFMS app" })).toBe(
      "OllieFMS app (evil.example)",
    );
    expect(clientLabel(ADDRESS, { kind: "metadata", name: null })).toBe("claude.ai");
    expect(clientLabel("abc", { kind: "dynamic", name: "Claude (claude.ai)" })).toBe(
      "Claude (claude.ai) (unverified)",
    );
  });

  it("is null when it has none", () => {
    expect(clientLabel("abc", { kind: "dynamic", name: "" })).toBeNull();
    expect(clientLabel("abc", { kind: "interactive", name: " " })).toBeNull();
  });
});
