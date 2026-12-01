import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user as userTable } from "../../src/db/schema/auth.js";
import { uuidv7 } from "../../src/ids.js";
import { from, type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";

// The plan's spike (§3.1, §10 point 4): would better-auth take the reserved
// placeholder <user id>@invalid for a user with no email? It records what
// better-auth does with each form. Outcome: its adapter stores either, but its
// email sign-in refuses a dotless domain as an invalid address, so the built-in
// accounts keep the fallback, <username>@local.invalid, and no data changes.
// Whatever the form, an address in .invalid is never shown and never linked
// (test/unit/placeholder-address.test.ts).

const PASSWORD = "correct horse battery";
let t: TestApp;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

const signInByEmail = (email: string, ip: string) =>
  t.app.request(
    "/v1/auth/sign-in/email",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    },
    from(ip),
  );

describe("the placeholder address better-auth accepts", () => {
  it("stores <id>@invalid through the internal adapter", async () => {
    // createUserAccount writes the user through better-auth's internal adapter.
    const id = uuidv7();
    const created = await createUser(t, {
      username: "spike.dotless",
      password: PASSWORD,
      roles: [],
      email: `${id}@invalid`,
    });
    const [row] = await t.db.select().from(userTable).where(eq(userTable.id, created.id));
    expect(row?.email).toBe(`${id}@invalid`);
    // Email sign-in validates the address first: a dotless domain is not one.
    const res = await signInByEmail(`${id}@invalid`, "198.51.100.40");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_EMAIL" });
  });

  it("takes <username>@local.invalid, the form the built-in accounts use", async () => {
    const user = await createUser(t, { username: "spike.local", password: PASSWORD, roles: [] });
    expect(user.email).toBe("spike.local@local.invalid");
    const res = await signInByEmail("spike.local@local.invalid", "198.51.100.41");
    expect(res.status).not.toBe(400);
  });
});
