import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { session as sessionTable } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser, signInAs } from "../helpers/fixtures.js";

let t: TestApp;
let driverHeaders: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, {
    username: "dana.driver",
    password: "correct horse battery",
    roles: ["driver"],
  });
  driverHeaders = (await signInAs(t, "dana.driver", "correct horse battery")).headers;
});
afterAll(async () => {
  await t.stop();
});

describe("/v1/auth/* allowlist", () => {
  it("still rejects public sign-up", async () => {
    const res = await t.app.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "sneaky",
        email: "sneaky2@example.test",
        password: "correct horse battery",
        username: "sneaky2",
      }),
    });
    expect(res.status).toBeGreaterThanOrEqual(400);
  });

  it("allows get-session so the allowlist is not over-tight", async () => {
    const res = await t.app.request("/v1/auth/get-session", { headers: driverHeaders });
    expect(res.status).toBe(200);
  });
});

describe("a stored wildcard", () => {
  // No route writes one: sign-in refuses the name. A row changed in the database
  // is what is left.
  it.each([[["*"]], [["users:*", "events:*", "*"]]])(
    "of %j grants a session nothing, even an owner's",
    async (stored) => {
      const username = `wild.owner.${stored.length}`;
      const owner = await createUser(t, { username, password: "correct horse battery", roles: ["owner"] });
      const { headers } = await signInAs(t, username, "correct horse battery");
      await t.db.update(sessionTable).set({ scopes: stored }).where(eq(sessionTable.userId, owner.id));
      const me = await (await t.app.request("/v1/me", { headers })).json();
      expect(me).toMatchObject({ id: owner.id, scopes: [], scopedDown: true });
      for (const path of ["/v1/principals", "/v1/events", "/v1/events/stream"]) {
        expect((await t.app.request(path, { headers })).status, path).toBe(403);
      }
    },
  );
});
