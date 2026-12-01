import { describe, expect, it, vi } from "vitest";

describe("better-auth production limiter", () => {
  it("does not share one sign-in bucket or spend the failure budget", async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    vi.resetModules();
    const { isProduction } = await import("@better-auth/core/env");
    expect(isProduction).toBe(true);
    const { from, testApp } = await import("../helpers/app.js");
    const { createUser } = await import("../helpers/fixtures.js");
    const t = await testApp();
    try {
      await createUser(t, { username: "prod.user", password: "correct horse battery", roles: ["owner"] });
      const post = (path: string, ip: string) =>
        t.app.request(
          path,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ username: "prod.user", password: "correct horse battery" }),
          },
          from(ip),
        );
      const forwarded: number[] = [];
      for (let i = 0; i < 4; i++)
        forwarded.push((await post("/v1/auth/sign-in/username", "203.0.113.9")).status);
      expect(forwarded).toEqual([200, 200, 200, 200]);
      expect((await post("/v1/auth/sign-in", "203.0.113.9")).status).toBe(200);
    } finally {
      await t.stop();
      process.env.NODE_ENV = prev;
      vi.resetModules();
    }
  }, 120_000);
});
