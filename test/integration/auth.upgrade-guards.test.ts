import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  account as accountTable,
  session as sessionTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { createAccountStore } from "../../src/idp/accountStore.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { signInWithPassword } from "../helpers/tokens.js";

// This server relies on behaviour inside better-auth that its types do not
// promise. These tests fail when an upgrade changes that behaviour.

const PASSWORD = "correct horse battery";

let t: TestApp;
const store = () => createAccountStore(t.db, t.config, { quiet: true });
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});
afterEach(() => {
  vi.restoreAllMocks();
});

// A password set by better-auth 1.7.20 before the upgrade.
const OLD_PASSWORD = "upgrade fixture throwaway 1.7.20";
const OLD_HASH =
  "865ad619782e5b9f1ebf0ce9560395c6:53f2e12e0bdd896ffb3ddd4689c876ecbe083ca339d05a7992704bbd9e52d891bebfd46604c049bcf362e2560bbcb834eee14e52384db6e8958d10e34919ec3b";
const HASH_SHAPE = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

// Stored hashes are never rewritten. A changed format or changed scrypt
// parameters would lock every existing user out.
describe("passwords stored by the previous better-auth", () => {
  it("verify, and sign in at the authorization server", async () => {
    const user = await createUser(t, { username: "guard.old.hash", password: PASSWORD, roles: ["driver"] });
    await t.db
      .update(accountTable)
      .set({ password: OLD_HASH })
      .where(and(eq(accountTable.userId, user.id), eq(accountTable.providerId, "credential")));

    const { password } = await store().$context;
    expect(await password.verify({ hash: OLD_HASH, password: OLD_PASSWORD })).toBe(true);
    expect(await password.verify({ hash: OLD_HASH, password: PASSWORD })).toBe(false);
    expect((await signInWithPassword(t, "guard.old.hash", OLD_PASSWORD)).token).toBeTypeOf("string");
  });

  it("have the same shape and length limits as new ones", async () => {
    const { password } = await store().$context;
    expect(OLD_HASH).toMatch(HASH_SHAPE);
    expect(await password.hash(PASSWORD)).toMatch(HASH_SHAPE);
    // The admin CLI enforces these two numbers on the passwords it sets.
    expect(password.config).toEqual({ minPasswordLength: 8, maxPasswordLength: 128 });
  });
});

// The account store creates users and sets passwords. It serves no route and
// makes no session: one written through it has no kind, which the database
// refuses (src/idp/accountStore.ts).
describe("the account store", () => {
  it("cannot make a session", async () => {
    const user = await createUser(t, {
      username: "guard.store.session",
      password: PASSWORD,
      roles: ["driver"],
    });
    const ctx = await store().$context;
    await expect(ctx.internalAdapter.createSession(user.id)).rejects.toThrow();
    expect(await t.db.select().from(sessionTable).where(eq(sessionTable.userId, user.id))).toEqual([]);
  });

  it("is never mounted: no source file calls a handler on it", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    walk("src");
    const users = files.filter((file) => /accountStore\.js"/.test(readFileSync(file, "utf8")));
    expect(users.length).toBeGreaterThan(0);
    for (const file of users) expect(readFileSync(file, "utf8"), file).not.toMatch(/\.handler\b/);
  });
});

// No route reaches the store. This is the second lock: better-auth's own
// refusal, should one ever be exposed or called from server code with a
// client's body.
describe("roles, extraScopes and status are not client input", () => {
  const privileged = { roles: ["owner"], extraScopes: ["users:write"], status: "disabled" };
  const stored = async (username: string) =>
    (
      await t.db
        .select({
          name: userTable.name,
          roles: userTable.roles,
          extraScopes: userTable.extraScopes,
          status: userTable.status,
        })
        .from(userTable)
        .where(eq(userTable.username, username))
    )[0];
  const signUp = (username: string) => ({
    body: {
      name: username,
      email: `${username}@example.test`,
      password: PASSWORD,
      username,
      ...privileged,
    } as never,
  });

  it("sign-up is refused by the store, and writes no user", async () => {
    await expect(store().api.signUpEmail(signUp("guard.signup.off"))).rejects.toThrow();
    expect(await stored("guard.signup.off")).toBeUndefined();
  });

  // better-auth takes no client value for a field marked input: false.
  it("marks roles, extraScopes and status as no client input on the store", () => {
    const fields = store().options.user?.additionalFields ?? {};
    for (const name of ["roles", "extraScopes", "status"] as const) {
      expect(fields[name], name).toMatchObject({ input: false });
    }
    expect(store().options.emailAndPassword).toMatchObject({ disableSignUp: true });
  });
});
