import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

describe("users", () => {
  it("creates a user with roles and a username", async () => {
    const u = await createUser(t, {
      username: "jim.phillips",
      password: "correct horse battery",
      roles: ["owner", "driver"],
    });
    expect(u.username).toBe("jim.phillips");
    expect((u as unknown as { roles: string[] }).roles).toEqual(["owner", "driver"]);
  });
  it("rejects an invalid username", async () => {
    await expect(
      createUser(t, { username: "Jim Phillips", password: "correct horse battery", roles: ["driver"] }),
    ).rejects.toThrow();
  });

  it("rejects the public sign-up route and does not create a user", async () => {
    const res = await t.app.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "sneaky",
        email: "sneaky@example.test",
        password: "correct horse battery",
        username: "sneaky",
        roles: ["owner"],
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
    const rows = await t.db.select().from(user).where(eq(user.username, "sneaky"));
    expect(rows).toHaveLength(0);
  });
});
