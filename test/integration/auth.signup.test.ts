import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
    expect((u as { roles: string[] }).roles).toEqual(["owner", "driver"]);
  });
  it("rejects an invalid username", async () => {
    await expect(
      createUser(t, { username: "Jim Phillips", password: "correct horse battery", roles: ["driver"] }),
    ).rejects.toThrow();
  });
});
