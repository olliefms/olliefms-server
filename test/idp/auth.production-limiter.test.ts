import { describe, expect, it, vi } from "vitest";

describe("better-auth production limiter", () => {
  it("does not share one sign-in bucket or spend the failure budget", async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    vi.resetModules();
    const { isProduction } = await import("@better-auth/core/env");
    expect(isProduction).toBe(true);
    const { testApp } = await import("../helpers/app.js");
    const { createUser } = await import("../helpers/fixtures.js");
    const { passwordAttempt } = await import("../helpers/tokens.js");
    const t = await testApp();
    try {
      await createUser(t, { username: "prod.user", password: "correct horse battery", roles: ["owner"] });
      // The authorization server's sign-in page, the only password path.
      const statuses: number[] = [];
      for (let i = 0; i < 5; i++) {
        statuses.push(
          (await passwordAttempt(t, "prod.user", "correct horse battery", { peer: "127.0.0.9" })).res.status,
        );
      }
      expect(statuses).toEqual([303, 303, 303, 303, 303]);
    } finally {
      await t.stop();
      process.env.NODE_ENV = prev;
      vi.resetModules();
    }
  }, 120_000);
});
