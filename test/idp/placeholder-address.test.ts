import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { user as userTable } from "../../src/db/schema/auth.js";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";

// The plan's spike (§3.1, §10 point 4): would better-auth take the reserved
// placeholder <user id>@invalid for a user with no email? Its adapter stores
// either form. The built-in accounts keep the fallback, <username>@local.invalid,
// and no data changes. No sign-in takes an email since #18 (the authorization
// server's page takes a username). Whatever the form, an address in .invalid
// is never shown and never linked (test/unit/placeholder-address.test.ts).

const PASSWORD = "correct horse battery";
let t: TestApp;

beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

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
  });

  it("takes <username>@local.invalid, the form the built-in accounts use", async () => {
    const user = await createUser(t, { username: "spike.local", password: PASSWORD, roles: [] });
    expect(user.email).toBe("spike.local@local.invalid");
  });
});
