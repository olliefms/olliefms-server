import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { user as userTable } from "../../src/db/schema/auth.js";
import { oauthClient } from "../../src/db/schema/idp.js";
import { adminAudit } from "../../src/db/schema/index.js";
import { entitledScopes } from "../../src/idp/roles.js";
import { DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import { forgetTunables, tenantTunables } from "../../src/tenancy/settings.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { auditDuring, cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { oauthKit } from "../helpers/oauth.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

// The split of administration (issue #78, docs/operations/operator-access.md):
// a company's administrator (system:admin) keeps its company and gets no reach
// over the server; the operator (instance:*) is a service account only the
// host's CLI makes, with no reach into a company's records.

const RESOURCE = "http://localhost:3000";
const PASSWORD = "correct horse battery";

let t: TestApp;
let owner: Record<string, string>;
let fleet: Record<string, string>;
let operator: Record<string, string>;
let operatorId: string;
let operatorPrincipal: string;

type Json = Record<string, unknown>;

async function call(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}
const slugOf = (r: { body: Json }) => String(r.body.type).split("/").pop();

const createArgs = (...rest: string[]) => ["idp", "service-account", "create", ...rest, "--json"];

async function serviceToken(clientId: string, secret: string) {
  const res = await t.app.request("/idp/oauth2/token", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "client_credentials", resource: RESOURCE }).toString(),
  });
  expect(res.status).toBe(200);
  return { authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}` };
}

beforeAll(async () => {
  t = await testApp({ GEOFENCE_RADIUS_METERS: "300" });
  await createUser(t, { username: "olive", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "fred", password: PASSWORD, roles: ["fleet_manager"] });
  owner = (await accessTokenFor(t, "olive")).headers;
  fleet = (await accessTokenFor(t, "fred")).headers;
  const made = await cli(
    t,
    createArgs(
      "--name",
      "Operator",
      "--scope",
      "instance:read",
      "--scope",
      "instance:write",
      "--allow-privileged",
    ),
  );
  expect(made.code, made.stderr).toBe(0);
  const account = made.json() as { clientId: string; clientSecret: string; principalId: string };
  operatorId = account.clientId;
  operatorPrincipal = account.principalId;
  operator = await serviceToken(account.clientId, account.clientSecret);
});
afterAll(async () => {
  setFallbackTenant(DEFAULT_TENANT_ID);
  await t?.stop();
});

describe("who can hold an operator scope", () => {
  it("is not the owner, whose token holds system:admin as before and no instance scope", async () => {
    const { body } = await call("GET", "/v1/me", owner);
    expect(body.scopes).toContain("olliefms:system:admin");
    expect((body.scopes as string[]).filter((s) => s.includes("instance:"))).toEqual([]);
  });

  it("needs --allow-privileged on the CLI, and the default tenant", async () => {
    const plain = await cli(t, createArgs("--name", "O", "--scope", "instance:read"));
    expect(plain.code).toBe(4);
    expect(plain.stdout + plain.stderr).toContain('"reason":"privileged-scope"');

    expect((await cli(t, ["tenant", "create", "elsewhere", "--name", "Elsewhere"])).code).toBe(0);
    try {
      const other = await cli(t, [
        "--tenant",
        "elsewhere",
        ...createArgs("--name", "O", "--scope", "instance:read", "--allow-privileged"),
      ]);
      expect(other.code).toBe(4);
      expect(other.stdout + other.stderr).toContain('"reason":"operator-scope"');
    } finally {
      setFallbackTenant(DEFAULT_TENANT_ID);
    }
  });

  it("is refused to a service account made over the API, whatever the caller holds", async () => {
    for (const scope of ["instance:read", "instance:provision", "olliefms:instance:write"]) {
      const res = await call("POST", "/v1/idp/clients", owner, {
        kind: "service",
        name: "Sneaky",
        scopes: [scope],
        allowPrivileged: true,
      });
      expect(res.status, scope).toBe(422);
      expect(slugOf(res)).toBe("operator-scope");
    }
    expect(await t.db.select().from(oauthClient).where(eq(oauthClient.name, "Sneaky"))).toEqual([]);
  });

  it("is refused to a user by the CLI and the API, and grants nothing when stored behind them", async () => {
    const byCli = await cli(t, [
      "user",
      "scope",
      "grant",
      "fred",
      "instance:write",
      "--allow-privileged",
      "--json",
    ]);
    expect(byCli.code).toBe(4);
    expect(byCli.stdout + byCli.stderr).toContain('"reason":"operator-scope"');
    const [fred] = await t.db.select().from(userTable).where(eq(userTable.username, "fred"));
    const byApi = await call("PUT", `/v1/idp/users/${fred?.id}/scopes`, owner, {
      scopes: ["olliefms:instance:write"],
      allowPrivileged: true,
    });
    expect(byApi.status).toBe(422);
    expect(slugOf(byApi)).toBe("operator-scope");
    expect(entitledScopes(["owner"], ["instance:write"])).not.toContain("instance:write");
  });

  it("is dropped from what a person's client asks for", async () => {
    const [olive] = await t.db.select().from(userTable).where(eq(userTable.username, "olive"));
    const kit = oauthKit(t);
    const { clientId } = await kit.client({ authMethod: "none", firstParty: true });
    const tokens = await kit.codeFlow({
      cookie: kit.idpCookie(await kit.issueSession(olive?.id as string)),
      clientId,
      scope: "olliefms:trips:read olliefms:instance:read olliefms:instance:provision olliefms:instance:write",
    });
    const me = await call("GET", "/v1/me", { authorization: `Bearer ${tokens.access_token}` });
    expect(me.body.scopes).toEqual(["olliefms:trips:read"]);
  });
});

describe("discovery", () => {
  it("does not tell clients to ask for the operator's scopes", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/idp/.well-known/openid-configuration"]) {
      const { body } = await call("GET", path, {});
      expect(body.scopes_supported, path).toContain("olliefms:system:admin");
      expect((body.scopes_supported as string[]).filter((s) => s.includes("instance:"))).toEqual([]);
    }
  });
});

describe("an owner cannot take over the operator's account", () => {
  it("is refused a new secret, disabling, enabling and deleting it", async () => {
    for (const [method, path] of [
      ["POST", `/v1/idp/clients/${operatorId}/rotate-secret`],
      ["POST", `/v1/idp/clients/${operatorId}/disable`],
      ["POST", `/v1/idp/clients/${operatorId}/enable`],
      ["DELETE", `/v1/idp/clients/${operatorId}`],
      ["POST", `/v1/principals/${operatorPrincipal}/disable`],
    ] as const) {
      const res = await call(method, path, owner);
      expect(res.status, path).toBe(403);
      expect(res.body.requiredScope, path).toBe("olliefms:instance:read");
    }
    expect((await call("GET", "/v1/instance/tenants", operator)).status).toBe(200);
  });
});

describe("a sign-up service's account", () => {
  it("adds a company and invites its owner, and can't lock any company out", async () => {
    const made = await cli(
      t,
      createArgs(
        ...["--name", "Sign-up", "--scope", "instance:read", "--scope", "instance:provision"],
        "--allow-privileged",
      ),
    );
    expect(made.code, made.stderr).toBe(0);
    const account = made.json() as { clientId: string; clientSecret: string };
    const signUp = await serviceToken(account.clientId, account.clientSecret);
    const path = "/v1/instance/tenants/newco";
    const added = await call("POST", "/v1/instance/tenants", signUp, {
      slug: "newco",
      name: "Newco",
      baseUrl: "https://newco.fleet.test",
    });
    expect(added.status).toBe(201);
    expect((await call("POST", `${path}/owner-invitation`, signUp, { username: "nora" })).status).toBe(201);
    expect((await call("GET", path, signUp)).body.status).toBe("active");
    for (const [method, what, body] of [
      ["PUT", "suspension", undefined],
      ["DELETE", "suspension", undefined],
      ["PUT", "closure", { reason: "unpaid" }],
      ["DELETE", "closure", undefined],
      ["PUT", "deletion", { reason: "requested" }],
      ["DELETE", "deletion", undefined],
    ] as const) {
      const res = await call(method, `${path}/${what}`, signUp, body);
      expect(res.status, `${method} ${what}`).toBe(403);
      expect(res.body.requiredScope).toBe("olliefms:instance:write");
    }
    expect((await call("GET", path, signUp)).body).toMatchObject({ status: "active", closing: null });
  });
});

describe("the tenant list", () => {
  it("is closed to a company's own people, owners included", async () => {
    for (const headers of [owner, fleet]) {
      const list = await call("GET", "/v1/instance/tenants", headers);
      expect(list.status).toBe(403);
      expect(list.body.requiredScope).toBe("olliefms:instance:read");
      for (const [method, path, body] of [
        ["POST", "/v1/instance/tenants", { slug: "x", name: "X" }],
        ["PUT", "/v1/instance/tenants/elsewhere/suspension", undefined],
        ["DELETE", "/v1/instance/tenants/elsewhere/suspension", undefined],
      ] as const) {
        const res = await call(method, path, headers, body);
        expect(res.status, path).toBe(403);
        expect(res.body.requiredScope, path).toBe(
          method === "POST" ? "olliefms:instance:provision" : "olliefms:instance:write",
        );
      }
    }
    expect((await call("GET", "/v1/instance/tenants", {})).status).toBe(401);
  });

  it("gives the operator no reach into a company", async () => {
    for (const path of ["/v1/loads", "/v1/idp/clients", "/v1/idp/users", "/v1/settings/fleet", "/v1/modules"])
      expect((await call("GET", path, operator)).status, path).toBe(403);
  });

  it("adds, reads, suspends and resumes a tenant, audited as the CLI does", async () => {
    const { result: made, rows } = await auditDuring(t, () =>
      call("POST", "/v1/instance/tenants", operator, {
        slug: "acme",
        name: " Acme Freight ",
        baseUrl: "https://acme.example.com/",
      }),
    );
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(made.body).toMatchObject({
      slug: "acme",
      name: "Acme Freight",
      status: "active",
      baseUrl: "https://acme.example.com",
    });
    expect(rows).toMatchObject([
      {
        command: "tenant create",
        target: "acme",
        osUser: "(api)",
        actorPrincipalId: operatorPrincipal,
        result: "ok",
        detail: { slug: "acme", tenantId: made.body.id, credentialKind: "token" },
      },
    ]);
    const again = await call("POST", "/v1/instance/tenants", operator, { slug: "acme", name: "Other" });
    expect(again.status).toBe(409);
    expect(slugOf(again)).toBe("tenant-exists");

    // A host name is one tenant's, whatever the port or path, and never the server's.
    for (const baseUrl of ["https://ACME.example.com:8443/x", "https://localhost"]) {
      const taken = await call("POST", "/v1/instance/tenants", operator, {
        slug: "copy",
        name: "C",
        baseUrl,
      });
      expect(taken.status, baseUrl).toBe(409);
      expect(slugOf(taken)).toBe("base-url-taken");
    }
    const byCli = await cli(t, [
      "tenant",
      "create",
      "copy",
      "--name",
      "C",
      "--base-url",
      "https://acme.example.com",
      "--json",
    ]);
    expect(byCli.code).toBe(4);
    expect(byCli.stdout + byCli.stderr).toContain('"reason":"base-url-taken"');
    const race = await Promise.all(
      ["one", "two"].map((slug) =>
        call("POST", "/v1/instance/tenants", operator, {
          slug,
          name: slug,
          baseUrl: "https://race.example.com",
        }),
      ),
    );
    expect(race.map((r) => r.status).sort()).toEqual([201, 409]);

    expect((await call("GET", "/v1/instance/tenants/acme", operator)).body).toEqual(made.body);
    for (const path of ["/v1/instance/tenants/nope", "/v1/instance/tenants/NOPE"])
      expect((await call("GET", path, operator)).status).toBe(404);

    const off = await call("PUT", "/v1/instance/tenants/acme/suspension", operator);
    expect(off.body).toMatchObject({ slug: "acme", status: "suspended" });
    expect((await call("PUT", "/v1/instance/tenants/acme/suspension", operator)).body.status).toBe(
      "suspended",
    );
    const on = await call("DELETE", "/v1/instance/tenants/acme/suspension", operator);
    expect(on.body.status).toBe("active");
    expect((await call("PUT", "/v1/instance/tenants/nope/suspension", operator)).status).toBe(404);
    const own = await call("PUT", "/v1/instance/tenants/default/suspension", operator);
    expect(own.status).toBe(409);
    expect(slugOf(own)).toBe("default-tenant");
    const refusals = await t.db
      .select()
      .from(adminAudit)
      .where(and(like(adminAudit.command, "tenant suspend"), eq(adminAudit.result, "refused")));
    expect(refusals.map((r) => (r.detail as Json).refusal).sort()).toEqual(["default-tenant", "not-found"]);
  });

  it("pages, and refuses a bad slug, name or base URL", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: { status: number; body: Json } = await call(
        "GET",
        `/v1/instance/tenants?limit=1${cursor ? `&cursor=${cursor}` : ""}`,
        operator,
      );
      expect(res.status).toBe(200);
      for (const item of res.body.items as Array<{ slug: string }>) seen.push(item.slug);
      cursor = res.body.nextCursor as string | null;
    } while (cursor);
    // The last is whichever won the race above: a tenant's row is never deleted.
    expect(seen).toEqual(["default", "elsewhere", "newco", "acme", expect.stringMatching(/^(one|two)$/)]);
    for (const body of [
      { slug: "Bad Slug", name: "X" },
      { slug: "ok", name: " " },
      { slug: "ok", name: "X", baseUrl: "http://plain.example.com" },
      { slug: "ok", name: "X", baseUrl: "https://u:p@example.com" },
      { slug: "ok", name: "X", baseUrl: "https://ok.example.com/?" },
      { slug: "ok", name: "X", baseUrl: "https://ok.example.com/#" },
      { slug: "ok", name: "X", status: "suspended" },
    ])
      expect((await call("POST", "/v1/instance/tenants", operator, body)).status).toBe(400);
  });

  it("stops at once when the operator's account is disabled on the host", async () => {
    expect((await cli(t, ["idp", "service-account", "disable", operatorId])).code).toBe(0);
    const refused = await call("PUT", "/v1/instance/tenants/acme/suspension", operator);
    expect([401, 403]).toContain(refused.status);
    expect((await cli(t, ["idp", "service-account", "enable", operatorId])).code).toBe(0);
    expect((await call("GET", "/v1/instance/tenants/acme", operator)).body.status).toBe("active");
  });
});

describe("a company's fleet settings", () => {
  const setting = (body: Json, name: string) =>
    (body.settings as Array<{ name: string }>).find((s) => s.name === name);

  it("are the owner's to change, all or none, audited one row each", async () => {
    const before = await call("GET", "/v1/settings/fleet", owner);
    expect(setting(before.body, "GEOFENCE_RADIUS_METERS")).toMatchObject({
      own: null,
      server: "300",
      effective: "300",
    });
    const { result, rows } = await auditDuring(t, () =>
      call("PATCH", "/v1/settings/fleet", owner, {
        GEOFENCE_RADIUS_METERS: "800",
        COMPLIANCE_NOTICE_DAYS: "7, 30",
      }),
    );
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(setting(result.body, "GEOFENCE_RADIUS_METERS")).toMatchObject({ own: "800", effective: "800" });
    expect(setting(result.body, "COMPLIANCE_NOTICE_DAYS")).toMatchObject({ own: "30,7" });
    expect(rows.map((r) => [r.command, r.target])).toEqual([
      ["tenant settings set", "GEOFENCE_RADIUS_METERS"],
      ["tenant settings set", "COMPLIANCE_NOTICE_DAYS"],
    ]);
    expect((await tenantTunables(t.db)).geofenceRadiusMeters).toBe(800);

    const bad = await call("PATCH", "/v1/settings/fleet", owner, {
      GEOFENCE_RADIUS_METERS: null,
      GEOFENCE: "sometimes",
    });
    expect(bad.status).toBe(400);
    expect(bad.body.detail).toContain("GEOFENCE");
    expect((await call("PATCH", "/v1/settings/fleet", owner, { DATABASE_URL: "x" })).status).toBe(400);
    forgetTunables();
    expect((await tenantTunables(t.db)).geofenceRadiusMeters).toBe(800);

    const back = await call("PATCH", "/v1/settings/fleet", owner, {
      GEOFENCE_RADIUS_METERS: null,
      COMPLIANCE_NOTICE_DAYS: null,
    });
    expect(setting(back.body, "GEOFENCE_RADIUS_METERS")).toMatchObject({ own: null, effective: "300" });
  });

  it("reach this company only", async () => {
    await call("PATCH", "/v1/settings/fleet", owner, { GEOFENCE: "off" });
    const { rows } = await t.pool.query("select id from tenant where slug = 'elsewhere'");
    expect((await runInTenant(rows[0].id, () => tenantTunables(t.db))).geofence).toBe("on");
    await call("PATCH", "/v1/settings/fleet", owner, { GEOFENCE: null });
  });

  it("are closed to a fleet manager", async () => {
    for (const method of ["GET", "PATCH"]) {
      const res = await call(method, "/v1/settings/fleet", fleet, method === "PATCH" ? {} : undefined);
      expect(res.status).toBe(403);
      expect(res.body.requiredScope).toBe(`olliefms:${SCOPE.systemAdmin}`);
    }
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, operator, "/v1/instance/tenants");
});
