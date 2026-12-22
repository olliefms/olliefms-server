import { eq, getTableColumns } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BUILTIN_ISSUER,
  findPrincipal,
  findPrincipalBySubject,
  setStatus,
  shownIssuer,
} from "../../src/core/auth/directory.js";
import { account, principal as principalTable, user as userTable } from "../../src/db/schema/index.js";
import { createUserAccount } from "../../src/idp/users.js";
import { uuidv7 } from "../../src/ids.js";
import { type TestApp, testApp } from "../helpers/app.js";

const PASSWORD = "correct horse battery";
const ISSUER = "https://idp.example.test";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.stop();
});

type NewPrincipal = typeof principalTable.$inferInsert;
const insert = (over: Partial<NewPrincipal> = {}) =>
  t.db
    .insert(principalTable)
    .values({ kind: "user", issuer: ISSUER, subject: uuidv7(), displayName: "someone", ...over })
    .returning();

const create = (input: Parameters<typeof createUserAccount>[2]) =>
  t.db.transaction((tx) => createUserAccount(tx, t.config, input));

const constraintOf = (name: string) => ({ cause: { constraint: name } });

describe("the principal table", () => {
  it("has no roles column", () => {
    expect(Object.keys(getTableColumns(principalTable)).sort()).toEqual([
      "createdAt",
      "displayName",
      "distanceUnit",
      "email",
      "emailVerified",
      "id",
      "issuer",
      "kind",
      "language",
      "lastSeenAt",
      "name",
      "signedOutAt",
      "status",
      "subject",
      "timeZone",
      "updatedAt",
      "username",
    ]);
  });

  it("defaults to active, unverified, unseen, with no email", async () => {
    const [row] = await insert();
    expect(row).toMatchObject({
      status: "active",
      email: null,
      emailVerified: false,
      lastSeenAt: null,
      username: null,
      name: null,
    });
    expect(row?.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it("lets two principals share an email", async () => {
    await insert({ email: "shared@example.com" });
    await expect(insert({ email: "shared@example.com" })).resolves.toHaveLength(1);
  });

  it("refuses a duplicate (issuer, subject), and allows the subject under another issuer", async () => {
    await insert({ subject: "dup" });
    await expect(insert({ subject: "dup" })).rejects.toMatchObject(
      constraintOf("principal_issuer_subject_unique"),
    );
    await expect(insert({ subject: "dup", issuer: `${ISSUER}/other` })).resolves.toHaveLength(1);
  });

  it("refuses an unknown kind or status", async () => {
    await expect(insert({ kind: "robot" as never })).rejects.toMatchObject(constraintOf("principal_kind"));
    await expect(insert({ status: "inactive" as never })).rejects.toMatchObject(
      constraintOf("principal_status"),
    );
  });
});

describe("createUserAccount", () => {
  it("writes the user and an active builtin principal with the same profile", async () => {
    const user = await create({
      username: "real.mail",
      password: PASSWORD,
      displayName: "Real Mail",
      email: "real@example.com",
      emailVerified: true,
      roles: ["driver"],
    });
    expect(await findPrincipalBySubject(t.db, BUILTIN_ISSUER, user.id)).toMatchObject({
      id: user.id,
      kind: "user",
      issuer: "builtin",
      subject: user.id,
      status: "active",
      displayName: "Real Mail",
      username: "real.mail",
      name: "Real Mail",
      email: "real@example.com",
      emailVerified: true,
      lastSeenAt: null,
    });
  });

  it.each([
    ["none given", undefined],
    ["a reserved one", "someone@invalid"],
  ])("never copies a placeholder address (%s)", async (_name, email) => {
    const username = `placeholder.${email ? "given" : "default"}`;
    const user = await create({
      username,
      roles: [],
      emailVerified: true,
      ...(email ? { email } : {}),
    });
    expect(await findPrincipal(t.db, user.id)).toMatchObject({ email: null, emailVerified: false });
  });

  it("leaves neither row when its transaction rolls back", async () => {
    let id = "";
    await expect(
      t.db.transaction(async (tx) => {
        id = (
          await createUserAccount(tx, t.config, { username: "rolled.back", password: PASSWORD, roles: [] })
        ).id;
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect(await findPrincipal(t.db, id)).toBeUndefined();
    expect(await t.db.select().from(userTable).where(eq(userTable.id, id))).toEqual([]);
    expect(await t.db.select().from(account).where(eq(account.userId, id))).toEqual([]);
  });

  it("leaves no user when the principal cannot be written", async () => {
    await t.pool.query(`
      create function principal_fail() returns trigger language plpgsql as $$
      begin raise exception 'forced'; end $$;
      create trigger principal_fail before insert on principal for each row execute function principal_fail();
    `);
    try {
      await expect(create({ username: "no.principal", password: PASSWORD, roles: [] })).rejects.toThrow();
    } finally {
      await t.pool.query("drop function principal_fail() cascade");
    }
    expect(await t.db.select().from(userTable).where(eq(userTable.username, "no.principal"))).toEqual([]);
  });
});

describe("a user without a principal", () => {
  const bare = (id: string) =>
    `insert into "user" (id, name, email) values ('${id}', 'bare', '${id}@example.com')`;

  it("cannot be committed: the key is checked at commit", async () => {
    const id = uuidv7();
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      // The statement itself passes, so the check is deferred.
      await client.query(bare(id));
      await expect(client.query("commit")).rejects.toMatchObject({ code: "23503" });
    } finally {
      await client.query("rollback");
      client.release();
    }
    await expect(t.pool.query(bare(id))).rejects.toMatchObject({ code: "23503" });
    expect((await t.pool.query(`select 1 from "user" where id = $1`, [id])).rowCount).toBe(0);
  });

  it("cannot be made by deleting its principal", async () => {
    const user = await create({ username: "keeps.principal", roles: [] });
    await expect(t.db.delete(principalTable).where(eq(principalTable.id, user.id))).rejects.toMatchObject({
      cause: { code: "23503" },
    });
  });

  it("commits when the principal is written later in the same transaction", async () => {
    const id = uuidv7();
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query(bare(id));
      await client.query(
        `insert into principal (id, kind, issuer, subject, display_name)
         values ($1, 'user', 'builtin', $2, 'bare')`,
        [id, id],
      );
      await client.query("commit");
    } finally {
      await client.query("rollback");
      client.release();
    }
    expect(await findPrincipal(t.db, id)).toMatchObject({ id });
  });
});

describe("the directory", () => {
  it("resolves a principal whose subject is not its id", async () => {
    const [row] = await insert({ subject: "external-subject-1" });
    expect(row?.id).not.toBe("external-subject-1");
    expect(await findPrincipalBySubject(t.db, ISSUER, "external-subject-1")).toMatchObject({ id: row?.id });
    expect(await findPrincipal(t.db, row?.id ?? "")).toMatchObject({
      issuer: ISSUER,
      subject: "external-subject-1",
    });
    expect(await findPrincipalBySubject(t.db, BUILTIN_ISSUER, "external-subject-1")).toBeUndefined();
    expect(await findPrincipalBySubject(t.db, ISSUER, row?.id ?? "")).toBeUndefined();
  });

  it("sets the status of one principal, and reports a principal that does not exist", async () => {
    const [row] = await insert();
    const [other] = await insert();
    const before = row?.updatedAt.getTime() ?? 0;
    const disabled = await setStatus(t.db, row?.id ?? "", "disabled");
    expect(disabled).toMatchObject({ id: row?.id, status: "disabled" });
    expect(disabled?.updatedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(await findPrincipal(t.db, other?.id ?? "")).toMatchObject({ status: "active" });
    expect(await setStatus(t.db, row?.id ?? "", "active")).toMatchObject({ status: "active" });
    expect(await setStatus(t.db, uuidv7(), "disabled")).toBeUndefined();
  });

  it("shows no issuer for a builtin principal", () => {
    expect(shownIssuer(BUILTIN_ISSUER)).toBeNull();
    expect(shownIssuer(ISSUER)).toBe(ISSUER);
  });
});
