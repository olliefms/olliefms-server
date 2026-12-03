import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config.js";
import { user as userTable } from "../../src/db/schema/auth.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { BOOTSTRAP_IGNORED, BootstrapProblem, bootstrapOwner } from "../../src/idp/bootstrap.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cliEnv, removeAllUsers, SECRETS } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// IDP_BOOTSTRAP_OWNER_*: the unattended first owner, only while the IdP has
// no users at all.

let t: TestApp;
let dir: string;

const configWith = (username: string, file: string) =>
  loadConfig({
    ...cliEnv(t.url),
    IDP_BOOTSTRAP_OWNER_USERNAME: username,
    IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: file,
  });

function passwordFile(name: string, content: string | Buffer) {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

const bootstrapRows = () => t.db.select().from(adminAudit).where(eq(adminAudit.command, "bootstrap owner"));

beforeAll(async () => {
  t = await testApp();
  dir = mkdtempSync(join(tmpdir(), "olliefms-bootstrap-"));
});
afterAll(async () => {
  await t.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
});

describe("IDP_BOOTSTRAP_OWNER_*", () => {
  it("creates the owner when there are no users, audits it and logs no password", async () => {
    const file = passwordFile("owner", `${SECRETS.first}\n`);
    const lines: string[] = [];
    const done = await bootstrapOwner(t.db, configWith("ops", file), (line) => lines.push(line));
    expect(done.created?.username).toBe("ops");
    const [row] = await t.db.select().from(userTable).where(eq(userTable.username, "ops"));
    expect(row?.roles).toEqual(["owner"]);
    // The trailing newline is not part of the password.
    await accessTokenFor(t, "ops");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`created owner ops (${row?.id})`);
    expect(lines[0]).toContain(`Delete ${file}`);
    expect(lines.join("\n")).not.toContain(SECRETS.first);
    const audit = (await bootstrapRows()).at(-1);
    expect(audit).toMatchObject({
      osUser: "(server)",
      actorPrincipalId: null,
      result: "ok",
      target: row?.id,
      detail: { username: "ops", userId: row?.id, roles: ["owner"], created: true },
    });
    expect(JSON.stringify(audit)).not.toContain(SECRETS.first);
  });

  it("goes through prepare at boot", async () => {
    const file = passwordFile("prepared", SECRETS.second);
    const config = configWith("boot-owner", file);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await createBuiltinAccounts({ db: t.db, config }).prepare();
    } finally {
      log.mockRestore();
    }
    const [row] = await t.db.select().from(userTable).where(eq(userTable.username, "boot-owner"));
    expect(row?.roles).toEqual(["owner"]);
  });

  it("is ignored when any user exists, and does not open the file", async () => {
    await createUser(t, { username: "someone", password: SECRETS.first, roles: ["driver"] });
    const lines: string[] = [];
    const before = (await bootstrapRows()).length;
    const done = await bootstrapOwner(t.db, configWith("ops", join(dir, "deleted-long-ago")), (line) =>
      lines.push(line),
    );
    expect(done.created).toBeNull();
    expect(lines).toEqual([BOOTSTRAP_IGNORED]);
    expect(await t.db.select().from(userTable).where(eq(userTable.username, "ops"))).toEqual([]);
    expect(await bootstrapRows()).toHaveLength(before);
  });

  it.each([
    [
      "a missing file",
      "ops",
      null,
      /^IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: cannot read the password \(ENOENT\)$/,
    ],
    ["a short password", "ops", "short", /^IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: the password must be/],
    ["a long password", "ops", "x".repeat(200), /^IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: the password must be/],
    ["bad UTF-8", "ops", Buffer.from([0xff, 0xfe, 0x41, 0x42]), /not valid UTF-8/],
    ["an oversized file", "ops", "x".repeat(5000), /too long/],
    ["a bad username", "Ops!", SECRETS.first, /^IDP_BOOTSTRAP_OWNER_USERNAME: /],
    ["a username shaped as an id", "0190a6b4-0000-7000-8000-000000000000", SECRETS.first, /USERNAME/],
  ])(
    "fails boot on %s while there are no users, naming the setting only",
    async (_, username, content, pattern) => {
      const file = content === null ? join(dir, "nowhere") : passwordFile(`f-${Math.random()}`, content);
      const attempt = bootstrapOwner(t.db, configWith(username, file), () => {});
      await expect(attempt).rejects.toThrow(BootstrapProblem);
      await expect(bootstrapOwner(t.db, configWith(username, file), () => {})).rejects.toThrow(pattern);
      try {
        await bootstrapOwner(t.db, configWith(username, file), () => {});
      } catch (err) {
        expect(String(err)).not.toContain(file);
        if (typeof content === "string") expect(String(err)).not.toContain(content);
      }
      expect(await t.db.select().from(userTable)).toEqual([]);
    },
  );

  it("creates one owner when two instances boot together", async () => {
    const file = passwordFile("race", SECRETS.third);
    const config = configWith("ops", file);
    const lines: string[] = [];
    const results = await Promise.all([
      bootstrapOwner(t.db, config, (line) => lines.push(line)),
      bootstrapOwner(t.db, config, (line) => lines.push(line)),
    ]);
    expect(results.filter((r) => r.created !== null)).toHaveLength(1);
    expect(await t.db.select().from(userTable)).toHaveLength(1);
    expect(lines.filter((line) => line === BOOTSTRAP_IGNORED)).toHaveLength(1);
  });
});

describe("the password file", () => {
  it("refuses a file that is not a regular file", async () => {
    await expect(bootstrapOwner(t.db, configWith("ops", "/dev/null"), () => {})).rejects.toThrow(
      /IDP_BOOTSTRAP_OWNER_PASSWORD_FILE: .*regular file/,
    );
    expect(await t.db.select().from(userTable)).toEqual([]);
  });

  it("warns when group or others may read it, and not otherwise", async () => {
    const open = passwordFile("readable", SECRETS.first);
    chmodSync(open, 0o644);
    const warnings: string[] = [];
    await bootstrapOwner(
      t.db,
      configWith("ops", open),
      () => {},
      (line) => warnings.push(line),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("IDP_BOOTSTRAP_OWNER_PASSWORD_FILE");
    expect(warnings[0]).not.toContain(SECRETS.first);
    await removeAllUsers(t);
    const closed = passwordFile("private", SECRETS.first);
    chmodSync(closed, 0o600);
    const none: string[] = [];
    await bootstrapOwner(
      t.db,
      configWith("ops", closed),
      () => {},
      (line) => none.push(line),
    );
    expect(none).toEqual([]);
  });
});
