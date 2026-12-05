import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BUILTIN_ISSUER, findPrincipal } from "../../src/core/auth/directory.js";
import {
  deviceCredential,
  device as deviceTable,
  principal as principalTable,
  truck as truckTable,
  user as userTable,
} from "../../src/db/schema/index.js";
import { uuidv7 } from "../../src/ids.js";
import { LocalIssuer } from "../auth-matrix/localIssuer.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli, removeAllUsers, SECRETS } from "../helpers/cli.js";
import { seedDevice, unlock, unlockRequest } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";

const RESOURCE = "http://localhost:3000";
const BUILTIN_URL = "http://localhost:3000/idp";
const OTHER = "https://other-idp.example.com";

let t: TestApp;
let local: LocalIssuer;
let dir: string;
let opsId: string;
let bobId: string;
let external: Record<string, string>;

beforeAll(async () => {
  t = await testApp();
  local = await LocalIssuer.start(RESOURCE);
  external = { OIDC_ISSUER: local.issuer };
  dir = await mkdtemp(join(tmpdir(), "olliefms-cli-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await local?.stop();
  await t?.stop();
});
beforeEach(async () => {
  await removeAllUsers(t);
  await t.db.delete(deviceCredential);
  await t.db.delete(deviceTable);
  await t.db.delete(truckTable);
  await t.db.delete(principalTable);
  local.discovery = "ok";
  local.jwks = "ok";
  opsId = (
    await createUser(t, {
      username: "ops",
      password: SECRETS.first,
      roles: ["owner"],
      email: "ops@example.com",
    })
  ).id;
  bobId = (await createUser(t, { username: "bob", password: SECRETS.first, roles: ["driver"] })).id;
});

async function insertPrincipal(over: Partial<typeof principalTable.$inferInsert> & { subject: string }) {
  const [row] = await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer: local.issuer, status: "active", displayName: over.subject, ...over })
    .returning();
  if (!row) throw new Error("no principal");
  return row;
}

const row = async (id: string) => {
  const found = await findPrincipal(t.db, id);
  if (!found) throw new Error("no principal");
  return found;
};

describe("principal list and show", () => {
  it("lists every principal with its label, never the builtin marker", async () => {
    await insertPrincipal({ subject: "ext-1", displayName: "Ext One", email: "e@example.com" });
    const res = await cli(t, ["principal", "list", "--json"]);
    expect(res.code).toBe(0);
    const { principals } = res.json();
    expect(principals).toHaveLength(3);
    const ops = principals.find((p: { id: string }) => p.id === opsId);
    expect(ops).toMatchObject({
      issuer: BUILTIN_URL,
      subject: opsId,
      displayName: "ops",
      email: "ops@example.com",
    });
    const bob = principals.find((p: { id: string }) => p.id === bobId);
    expect(bob).not.toHaveProperty("email");
    const text = await cli(t, ["principal", "list"]);
    expect(text.stdout).toContain("Ext One");
    expect(text.stdout).toContain(BUILTIN_URL);
    for (const out of [res.stdout, text.stdout]) expect(out).not.toMatch(/\bbuiltin\b/);
  });

  it("filters by issuer, status and kind", async () => {
    await insertPrincipal({ subject: "s1", kind: "service" });
    await insertPrincipal({ subject: "d1", status: "disabled" });
    const ids = async (argv: string[], env: Record<string, string> = {}) =>
      (await cli(t, ["principal", "list", ...argv, "--json"], { env }))
        .json()
        .principals.map((p: { subject: string }) => p.subject)
        .sort();
    expect(await ids(["--issuer", BUILTIN_URL])).toEqual([bobId, opsId].sort());
    expect(await ids(["--issuer", local.issuer], external)).toEqual(["d1", "s1"]);
    expect(await ids(["--status", "disabled"])).toEqual(["d1"]);
    expect(await ids(["--kind", "service"])).toEqual(["s1"]);
  });

  it("lists orphaned principals: any issuer but the configured one and device", async () => {
    await insertPrincipal({ subject: "ext" });
    await insertPrincipal({ subject: "other", issuer: OTHER });
    await insertPrincipal({ subject: "truck", issuer: "device", kind: "device" });
    const unlinked = await insertPrincipal({ subject: "x", issuer: "unlinked" });
    const subjects = async (env: Record<string, string>) =>
      (await cli(t, ["principal", "list", "--orphaned", "--json"], { env }))
        .json()
        .principals.map((p: { subject: string }) => p.subject)
        .sort();
    expect(await subjects({})).toEqual(["ext", "other", "x"].sort());
    expect(await subjects(external)).toEqual([bobId, opsId, "other", "x"].sort());
    const shown = (await cli(t, ["principal", "show", unlinked.id, "--json"])).json().principal;
    expect(shown).toMatchObject({ issuer: null, unlinked: true });
  });

  it.each([["builtin"], ["device"], ["unlinked"]])("refuses the marker %s as an issuer", async (marker) => {
    for (const argv of [
      ["principal", "list", "--issuer", marker],
      ["principal", "add", "--issuer", marker, "--subject", "s"],
    ]) {
      const res = await cli(t, argv);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain("markers, not issuers");
    }
    expect(await t.db.select().from(principalTable)).toHaveLength(2);
  });

  it("refuses --kind device and a bad --status", async () => {
    expect((await cli(t, ["principal", "list", "--kind", "device"])).code).toBe(2);
    expect((await cli(t, ["principal", "list", "--status", "gone"])).code).toBe(2);
  });

  it("shows one principal, and 3 for a missing one", async () => {
    const res = await cli(t, ["principal", "show", opsId, "--json"]);
    expect(res.code).toBe(0);
    expect(res.json().principal).toMatchObject({
      id: opsId,
      kind: "user",
      status: "active",
      issuer: BUILTIN_URL,
      email: "ops@example.com",
      emailVerified: false,
    });
    expect((await cli(t, ["principal", "show", uuidv7()])).code).toBe(3);
    expect((await cli(t, ["principal", "show", "not-an-id"])).code).toBe(2);
  });
});

describe("principal add", () => {
  it("creates an active principal at the configured issuer, audited", async () => {
    const { result, rows } = await auditDuring(t, () =>
      cli(
        t,
        ["principal", "add", "--issuer", local.issuer, "--subject", "alice-sub", "--name", "Alice", "--json"],
        {
          env: external,
        },
      ),
    );
    expect(result.code).toBe(0);
    const created = result.json().principal;
    expect(created).toMatchObject({
      status: "active",
      kind: "user",
      subject: "alice-sub",
      displayName: "Alice",
    });
    expect(await row(created.id)).toMatchObject({ issuer: local.issuer, name: "Alice", status: "active" });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      command: "principal add",
      target: created.id,
      result: "ok",
      detail: { principalId: created.id, issuer: local.issuer, subject: "alice-sub" },
    });
    expect(result.stderr).not.toContain("warning");
  });

  it("refuses an existing (issuer, subject) with exit 4", async () => {
    await insertPrincipal({ subject: "taken" });
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["principal", "add", "--issuer", local.issuer, "--subject", "taken"], { env: external }),
    );
    expect(result.code).toBe(4);
    expect(rows).toMatchObject([{ command: "principal add", result: "refused" }]);
  });

  it("warns for an issuer that is not the configured one", async () => {
    const res = await cli(t, ["principal", "add", "--issuer", OTHER, "--subject", "s"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("warning:");
    expect(res.stderr).toContain("not the configured issuer");
  });

  it("stores the built-in issuer URL as the built-in issuer", async () => {
    const id = uuidv7();
    const res = await cli(t, [
      "principal",
      "add",
      "--issuer",
      BUILTIN_URL,
      "--subject",
      id.toUpperCase(),
      "--json",
    ]);
    expect(res.code).toBe(0);
    expect(await row(res.json().principal.id)).toMatchObject({ issuer: BUILTIN_ISSUER, subject: id });
    expect(res.stdout).not.toMatch(/\bbuiltin\b/);
    expect(
      (await cli(t, ["principal", "add", "--issuer", BUILTIN_URL, "--subject", "not-a-user-id"])).code,
    ).toBe(2);
  });

  it("refuses a subject with control characters, or none", async () => {
    expect((await cli(t, ["principal", "add", "--issuer", OTHER, "--subject", "a\u0007b"])).code).toBe(2);
    expect((await cli(t, ["principal", "add", "--issuer", OTHER, "--subject", ""])).code).toBe(2);
    expect((await cli(t, ["principal", "add", "--issuer", OTHER])).code).toBe(2);
    expect(
      (await cli(t, ["principal", "add", "--issuer", "http://insecure.example.com", "--subject", "s"])).code,
    ).toBe(2);
  });
});

describe("principal relink and unlink", () => {
  it("moves a principal to a new subject, keeping its id, compare-and-set, audited", async () => {
    const p = await insertPrincipal({ subject: "old", issuer: OTHER });
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["principal", "relink", p.id, "--issuer", local.issuer, "--subject", "new", "--json"], {
        env: external,
      }),
    );
    expect(result.code).toBe(0);
    expect(await row(p.id)).toMatchObject({ issuer: local.issuer, subject: "new" });
    expect(rows).toMatchObject([
      {
        command: "principal relink",
        target: p.id,
        result: "ok",
        detail: {
          principalId: p.id,
          fromIssuer: OTHER,
          fromSubject: "old",
          toIssuer: local.issuer,
          toSubject: "new",
        },
      },
    ]);
  });

  it("refuses a subject held by another principal", async () => {
    await insertPrincipal({ subject: "held" });
    const p = await insertPrincipal({ subject: "mine", issuer: OTHER });
    const res = await cli(t, ["principal", "relink", p.id, "--issuer", local.issuer, "--subject", "held"], {
      env: external,
    });
    expect(res.code).toBe(4);
    expect(await row(p.id)).toMatchObject({ issuer: OTHER, subject: "mine" });
  });

  it("refuses to relink or unlink a device principal", async () => {
    const d = await insertPrincipal({ subject: "truck", issuer: "device", kind: "device" });
    expect((await cli(t, ["principal", "relink", d.id, "--issuer", OTHER, "--subject", "x"])).code).toBe(4);
    expect((await cli(t, ["principal", "unlink", d.id])).code).toBe(4);
    expect(await row(d.id)).toMatchObject({ issuer: "device", subject: "truck" });
  });

  it("unlinks: the principal matches no token, and the old pair is audited", async () => {
    const p = await insertPrincipal({ subject: "gone-sub", issuer: OTHER });
    const { result, rows } = await auditDuring(t, () => cli(t, ["principal", "unlink", p.id]));
    expect(result.code).toBe(0);
    expect(await row(p.id)).toMatchObject({ issuer: "unlinked", subject: p.id });
    expect(rows).toMatchObject([
      { command: "principal unlink", target: p.id, detail: { fromIssuer: OTHER, fromSubject: "gone-sub" } },
    ]);
  });

  it("warns when a built-in principal is relinked away, in built-in mode", async () => {
    const res = await cli(t, ["principal", "relink", bobId, "--issuer", OTHER, "--subject", "bob-ext"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("warning:");
    expect(res.stderr).toContain("sign-in");
    expect(await row(bobId)).toMatchObject({ issuer: OTHER, subject: "bob-ext" });
  });

  it("refuses to relink or unlink the last active owner's principal in built-in mode", async () => {
    for (const argv of [
      ["principal", "relink", opsId, "--issuer", OTHER, "--subject", "ops-ext"],
      ["principal", "unlink", opsId],
    ]) {
      const { result, rows } = await auditDuring(t, () => cli(t, argv));
      expect(result.code).toBe(4);
      expect(rows).toMatchObject([{ result: "refused", detail: { refusal: "last-owner" } }]);
    }
    expect(await row(opsId)).toMatchObject({ issuer: BUILTIN_ISSUER, subject: opsId });
    await createUser(t, { username: "ops2", password: SECRETS.first, roles: ["owner"] });
    expect((await cli(t, ["principal", "unlink", opsId])).code).toBe(0);
  });

  it("has no owner guard in external mode, and warns", async () => {
    const res = await cli(t, ["principal", "unlink", opsId], { env: external });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("cannot know who holds the owner role");
  });

  it("relinks from a map file, all or nothing, one audit row per principal", async () => {
    const a = await insertPrincipal({ subject: "a-old", issuer: OTHER });
    const b = await insertPrincipal({ subject: "b-old", issuer: OTHER });
    const file = join(dir, "map.json");
    await writeFile(
      file,
      JSON.stringify([
        { principal: a.id, subject: "a-new" },
        { principal: b.id, subject: "b-new" },
      ]),
    );
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["principal", "relink", "--map", file, "--json"], { env: external }),
    );
    expect(result.code).toBe(0);
    expect(await row(a.id)).toMatchObject({ issuer: local.issuer, subject: "a-new" });
    expect(await row(b.id)).toMatchObject({ issuer: local.issuer, subject: "b-new" });
    expect(rows.map((r) => r.target).sort()).toEqual([a.id, b.id].sort());
    expect(result.json().relinked).toHaveLength(2);
  });

  it("changes nothing when one map entry is refused", async () => {
    const a = await insertPrincipal({ subject: "a-old", issuer: OTHER });
    const b = await insertPrincipal({ subject: "b-old", issuer: OTHER });
    await insertPrincipal({ subject: "held" });
    const res = await cli(t, ["principal", "relink", "--map", "-", "--issuer", local.issuer], {
      env: external,
      stdin: JSON.stringify([
        { principal: a.id, subject: "a-new" },
        { principal: b.id, subject: "held" },
      ]),
    });
    expect(res.code).toBe(4);
    expect(await row(a.id)).toMatchObject({ issuer: OTHER, subject: "a-old" });
  });

  it.each([
    [
      "a duplicate principal",
      (a: string) => [
        { principal: a, subject: "x" },
        { principal: a, subject: "y" },
      ],
    ],
    [
      "a duplicate subject",
      (a: string, b: string) => [
        { principal: a, subject: "x" },
        { principal: b, subject: "x" },
      ],
    ],
    ["an entry that is not an object", () => ["nope"]],
    ["an extra field", (a: string) => [{ principal: a, subject: "x", issuer: OTHER }]],
  ])("refuses a map with %s as a usage error", async (_name, entries) => {
    const a = await insertPrincipal({ subject: "a-old", issuer: OTHER });
    const b = await insertPrincipal({ subject: "b-old", issuer: OTHER });
    const res = await cli(t, ["principal", "relink", "--map", "-"], {
      env: external,
      stdin: JSON.stringify(entries(a.id, b.id)),
    });
    expect(res.code).toBe(2);
    expect(await row(a.id)).toMatchObject({ subject: "a-old" });
  });

  it("refuses a map that names a missing principal, with 3", async () => {
    const res = await cli(t, ["principal", "relink", "--map", "-"], {
      env: external,
      stdin: JSON.stringify([{ principal: uuidv7(), subject: "x" }]),
    });
    expect(res.code).toBe(3);
  });
});

describe("principal disable and enable", () => {
  it("writes the principal only, and the next request is refused", async () => {
    const { result, rows } = await auditDuring(t, () => cli(t, ["principal", "disable", bobId, "--json"]));
    expect(result.code).toBe(0);
    expect(await row(bobId)).toMatchObject({ status: "disabled" });
    const [user] = await t.db.select().from(userTable).where(eq(userTable.id, bobId));
    expect(user?.status).toBe("active");
    expect(rows).toMatchObject([
      { command: "principal disable", target: bobId, detail: { previousStatus: "active" } },
    ]);
    expect((await cli(t, ["principal", "enable", bobId])).code).toBe(0);
    expect(await row(bobId)).toMatchObject({ status: "active" });
  });

  it("refuses to disable the last active owner in built-in mode, and not in external mode", async () => {
    const res = await cli(t, ["principal", "disable", opsId]);
    expect(res.code).toBe(4);
    expect(await row(opsId)).toMatchObject({ status: "active" });
    const ext = await cli(t, ["principal", "disable", opsId], { env: external });
    expect(ext.code).toBe(0);
    expect(ext.stderr).toContain("principal enable");
  });

  it.each([["built-in"], ["external"]] as const)(
    "disables a device's principal, deleting its bearers, and enables it again (%s mode)",
    async (mode) => {
      const env = mode === "external" ? { env: external } : {};
      const d = await seedDevice(t.db, { enrolledBy: opsId });
      const { headers } = await unlock(t.app, d.id, d.secret);
      const { result, rows } = await auditDuring(t, () =>
        cli(t, ["principal", "disable", d.id, "--json"], env),
      );
      expect(result.code).toBe(0);
      expect(result.json()).toMatchObject({ revoked: { deviceCredentials: 1 } });
      expect(rows).toMatchObject([
        {
          command: "principal disable",
          target: d.id,
          result: "ok",
          detail: { revoked: { deviceCredentials: 1 } },
        },
      ]);
      expect(await row(d.id)).toMatchObject({ status: "disabled" });
      expect((await t.app.request("/v1/me", { headers })).status).toBe(401);
      expect((await cli(t, ["principal", "enable", d.id], env)).code).toBe(0);
      expect(await row(d.id)).toMatchObject({ status: "active" });
      expect((await t.app.request("/v1/me", { headers })).status).toBe(401);
      expect((await unlockRequest(t.app, d.id, { secret: d.secret })).status).toBe(200);
    },
  );

  it.each([["built-in"], ["external"]] as const)(
    "refuses to enable the principal of a revoked device, or of none (%s mode)",
    async (mode) => {
      const env = mode === "external" ? { env: external } : {};
      const revoked = await seedDevice(t.db, { enrolledBy: opsId });
      expect((await cli(t, ["device", "revoke", revoked.id], env)).code).toBe(0);
      const bare = await insertPrincipal({
        subject: "truck",
        issuer: "device",
        kind: "device",
        status: "disabled",
      });
      for (const id of [revoked.id, bare.id]) {
        const { result, rows } = await auditDuring(t, () => cli(t, ["principal", "enable", id], env));
        expect(result.code).toBe(4);
        expect(rows).toMatchObject([
          {
            command: "principal enable",
            target: id,
            result: "refused",
            detail: { refusal: "device-revoked" },
          },
        ]);
        expect(await row(id)).toMatchObject({ status: "disabled" });
      }
    },
  );

  it("disables an external principal at once", async () => {
    const p = await insertPrincipal({ subject: "ext" });
    expect((await cli(t, ["principal", "disable", p.id], { env: external })).code).toBe(0);
    expect(await row(p.id)).toMatchObject({ status: "disabled" });
  });
});

describe("oidc verify", () => {
  const verify = (argv: string[], stdin: string, env = external) =>
    cli(t, ["oidc", "verify", ...argv], { env, stdin });

  it("runs the real verifier as a dry run: checks, claims, scopes and mapping, no writes", async () => {
    const p = await insertPrincipal({ subject: "alice" });
    local.now = Date.now();
    const token = await local.sign({ claims: { sub: "alice", scope: "olliefms:events:read openid" } });
    const before = (await t.db.select().from(principalTable)).length;
    const { result, rows } = await auditDuring(t, () => verify(["-", "--json"], token));
    expect(result.code).toBe(0);
    const out = result.json();
    expect(out.valid).toBe(true);
    expect(out.scopes).toEqual(["olliefms:events:read"]);
    expect(out.claims).toMatchObject({ sub: "alice", iss: local.issuer });
    expect(out.principal).toMatchObject({ id: p.id, status: "active" });
    expect(out.checks.every((c: { result: string }) => c.result === "ok")).toBe(true);
    expect(rows).toEqual([]);
    expect((await t.db.select().from(principalTable)).length).toBe(before);
    expect(result.stdout).not.toContain(token);
  });

  it("reads the token from a file, and says what provisioning would do for an unmapped subject", async () => {
    local.now = Date.now();
    const file = join(dir, "token.jwt");
    await writeFile(file, `${await local.sign({ claims: { sub: "nobody" } })}\n`);
    const res = await cli(t, ["oidc", "verify", file, "--json"], {
      env: { ...external, OIDC_PROVISIONING: "create" },
    });
    expect(res.code).toBe(0);
    expect(res.json().principal).toBeNull();
    expect(res.json().provisioning).toMatchObject({ mode: "create", outcome: "create" });
    expect(await t.db.select().from(principalTable)).toHaveLength(2);
  });

  it("reports a refused token with each check and exit 4", async () => {
    local.now = Date.now();
    const token = await local.sign({ claims: { aud: ["http://elsewhere.example.com"] } });
    const res = await verify(["-", "--json"], token);
    expect(res.code).toBe(4);
    const out = res.json();
    expect(out.valid).toBe(false);
    expect(out.reason).toBe("wrong audience");
    expect(out.checks.find((c: { result: string }) => c.result === "failed")).toBeTruthy();
    expect(res.stdout).not.toContain(token);
  });

  it("refuses a token typed as an argument without repeating it", async () => {
    local.now = Date.now();
    const token = await local.sign();
    const res = await cli(t, ["oidc", "verify", token], { env: external });
    expect(res.code).toBe(2);
    expect(res.stdout + res.stderr).not.toContain(token);
    expect(res.stdout + res.stderr).not.toContain(token.split(".")[1]);
  });

  it("exits 4 in built-in mode", async () => {
    const res = await cli(t, ["oidc", "verify", "-"], { stdin: "x.y.z" });
    expect(res.code).toBe(4);
  });
});

describe("oidc check", () => {
  it("confirms discovery and keys, and lists algorithms and scopes", async () => {
    const res = await cli(t, ["oidc", "check", "--json"], { env: external });
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({
      issuer: local.issuer,
      issuerMatches: true,
      keys: 1,
      algorithms: ["RS256"],
    });
    expect(res.json()).toHaveProperty("scopesSupported");
  });

  it("checks a named issuer in built-in mode", async () => {
    const res = await cli(t, ["oidc", "check", "--issuer", local.issuer, "--json"]);
    expect(res.code).toBe(0);
    expect((await cli(t, ["oidc", "check"])).code).toBe(2);
  });

  it("fails when discovery names another issuer", async () => {
    local.discovery = "wrong-issuer";
    const res = await cli(t, ["oidc", "check"], { env: external });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("issuer");
  });
});
