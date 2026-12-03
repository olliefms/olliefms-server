import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { user as userTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

let t: TestApp;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

describe("a stored wildcard", () => {
  // No route writes one: the CLI and the admin API refuse the name. A row
  // changed in the database is what is left.
  it.each([[["*"]], [["users:*", "events:*", "*"]]])(
    "of %j as extra scopes grants a token nothing beyond the roles",
    async (stored) => {
      const username = `wild.driver.${stored.length}`;
      const user = await createUser(t, { username, password: "correct horse battery", roles: ["driver"] });
      await t.db.update(userTable).set({ extraScopes: stored }).where(eq(userTable.id, user.id));
      const { headers } = await accessTokenFor(t, username, [
        SCOPE.meRead,
        SCOPE.usersRead,
        SCOPE.eventsRead,
      ]);
      const me = await (await t.app.request("/v1/me", { headers })).json();
      expect(me).toMatchObject({ id: user.id, scopes: ["olliefms:me:read"] });
      for (const path of ["/v1/principals", "/v1/events", "/v1/events/stream"]) {
        expect((await t.app.request(path, { headers })).status, path).toBe(403);
      }
    },
  );

  it("is no entitlement at all on a user with no roles", async () => {
    const user = await createUser(t, {
      username: "wild.nobody",
      password: "correct horse battery",
      roles: [],
    });
    await t.db
      .update(userTable)
      .set({ extraScopes: ["*"] })
      .where(eq(userTable.id, user.id));
    await expect(accessTokenFor(t, "wild.nobody", [SCOPE.meRead])).rejects.toThrow(/denied/);
  });
});
