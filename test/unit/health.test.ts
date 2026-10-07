import { describe, expect, it } from "vitest";
import { checkHealth } from "../../src/system/health.js";

describe("checkHealth", () => {
  it("returns true when the db responds", async () => {
    const ok = await checkHealth({ execute: async (_q) => [{ "?column?": 1 }] });
    expect(ok).toBe(true);
  });
  it("returns false when the db throws", async () => {
    const ok = await checkHealth({
      execute: async (_q) => {
        throw new Error("connection refused");
      },
    });
    expect(ok).toBe(false);
  });
  it("returns false when the db exceeds the timeout", async () => {
    const ok = await checkHealth({
      execute: (_q) => new Promise(() => {}),
    });
    expect(ok).toBe(false);
  }, 3000);
});
