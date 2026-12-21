import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUILTIN_ISSUER, findPrincipalBySubject } from "../../src/core/auth/directory.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { oauthClient } from "../../src/db/schema/idp.js";
import { principal as principalTable } from "../../src/db/schema/index.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { BACKLOG_SCOPE } from "../helpers/backlogScope.js";
import { auditDuring, SECRETS } from "../helpers/cli.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Service accounts over /v1/idp/clients (plan §4.4): kind "service" on the
// same collection, system:admin on every route, and a caller that must cover
// every scope it gives one (service-account-only scopes excepted).

const TYPE = "https://olliefms.org/problems/";
const RESOURCE = "http://localhost:3000";

let t: TestApp;
let owner: Record<string, string>;
let fleet: Record<string, string>;
let ownerId: string;

type Json = Record<string, unknown>;

async function call(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: unknown,
  extra: Record<string, string> = {},
) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...extra },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { res, status: res.status, body: (text ? JSON.parse(text) : null) as Json };
}

const create = (body: Json, headers = owner, extra: Record<string, string> = {}) =>
  call("POST", "/v1/idp/clients", headers, { kind: "service", ...body }, extra);

const row = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];

const tokenStatus = async (clientId: string, secret: string) =>
  (
    await t.app.request("/idp/oauth2/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", resource: RESOURCE }).toString(),
    })
  ).status;

beforeAll(async () => {
  t = await testApp();
  ownerId = (await createUser(t, { username: "olive", password: SECRETS.first, roles: ["owner"] })).id;
  await createUser(t, { username: "fiona", password: SECRETS.first, roles: ["fleet_manager"] });
  owner = (await accessTokenFor(t, "olive")).headers;
  fleet = (await accessTokenFor(t, "fiona")).headers;
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("POST /v1/idp/clients with kind service", () => {
  it("registers the client and its principal, answering the secret once with no-store", async () => {
    const { result, rows } = await auditDuring(t, () =>
      create({
        name: "Telematics",
        scopes: ["olliefms:positions:write", "trips:read"],
        description: "pushes positions",
        authMethod: "client_secret_post",
      }),
    );
    expect(result.status).toBe(201);
    expect(result.res.headers.get("cache-control")).toBe("no-store");
    const client = result.body.client as Json;
    const secret = result.body.clientSecret as string;
    const principal = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, client.clientId as string);
    expect(result.body.principalId).toBe(principal?.id);
    expect(client).toMatchObject({
      kind: "service",
      name: "Telematics",
      type: "confidential",
      authMethod: "client_secret_post",
      scopes: ["olliefms:positions:write", "olliefms:trips:read"],
      redirectUris: [],
      firstParty: false,
      status: "enabled",
      principalId: principal?.id,
      principalStatus: "active",
      description: "pushes positions",
      lastUsedAt: null,
    });
    expect((await row(client.clientId as string))?.clientSecret).toBe(hashSecret(secret));
    expect(rows).toMatchObject([
      {
        command: "idp service-account create",
        result: "ok",
        osUser: "(api)",
        actorPrincipalId: ownerId,
        target: client.clientId,
        detail: { name: "Telematics", principalId: principal?.id, credentialKind: "token" },
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).not.toContain("pushes positions");
    const one = await call("GET", `/v1/idp/clients/${client.clientId}`, owner);
    expect(one.body).toEqual(client);
  });

  it("refuses Idempotency-Key, unknown and OpenID Connect scopes, and an empty list", async () => {
    const before = (await t.db.select().from(oauthClient)).length;
    const keyed = await create({ name: "K", scopes: ["trips:read"] }, owner, { "idempotency-key": "s-1" });
    expect(keyed.status).toBe(400);
    for (const scopes of [["openid"], ["olliefms:nope:x"], ["*"]]) {
      const res = await create({ name: "S", scopes });
      expect(res.status, scopes[0]).toBe(422);
      expect(res.body.type).toBe(`${TYPE}unknown-scope`);
    }
    expect((await create({ name: "E", scopes: [] })).status).toBe(400);
    expect(
      (await create({ name: "E", scopes: ["trips:read"], redirectUris: ["https://x.example.com/cb"] }))
        .status,
    ).toBe(400);
    expect((await create({ name: "E", scopes: ["trips:read"], authMethod: "none" })).status).toBe(400);
    expect(
      (
        await call("POST", "/v1/idp/clients", owner, {
          kind: "dynamic",
          name: "D",
          redirectUris: ["https://x.example.com/cb"],
        })
      ).status,
    ).toBe(400);
    const none = await create({ name: "H", scopes: [BACKLOG_SCOPE] });
    expect(none.status).toBe(422);
    expect(none.body.type).toBe(`${TYPE}unavailable-scope`);
    expect((await t.db.select().from(oauthClient)).length).toBe(before);
  });

  it("needs allowPrivileged for system:admin and users:write (422 privileged-scope)", async () => {
    for (const scope of ["system:admin", "users:write"]) {
      const res = await create({ name: "P", scopes: [scope] });
      expect(res.status, scope).toBe(422);
      expect(res.body.type).toBe(`${TYPE}privileged-scope`);
    }
    expect((await create({ name: "P", scopes: ["system:admin"], allowPrivileged: true })).status).toBe(201);
  });

  it("refuses a caller that does not cover a requested scope, naming it; service-account-only scopes excepted", async () => {
    const narrowed = (await accessTokenFor(t, "olive", [SCOPE.systemAdmin, SCOPE.tripsRead])).headers;
    const before = (await t.db.select().from(oauthClient)).length;
    const { result, rows } = await auditDuring(t, () =>
      create({ name: "Wide", scopes: ["trips:read", "pay:write", "rates:write"] }, narrowed),
    );
    expect(result.status).toBe(403);
    expect(result.body.type).toBe(`${TYPE}insufficient_scope`);
    expect(result.body.requiredScope).toBe("olliefms:pay:write");
    expect(rows).toMatchObject([{ command: "idp service-account create", result: "refused" }]);
    expect((await t.db.select().from(oauthClient)).length).toBe(before);
    const ok = await create({ name: "Positions", scopes: ["trips:read", "positions:write"] }, narrowed);
    expect(ok.status).toBe(201);
  });

  it("is system:admin only: a fleet manager is 403 naming it, a device 403", async () => {
    const res = await create({ name: "F", scopes: ["trips:read"] }, fleet);
    expect(res.status).toBe(403);
    expect(res.body.requiredScope).toBe("olliefms:system:admin");
    const enrolled = await enrol(t, owner);
    const device = (await unlock(t.app, enrolled.device.id, enrolled.secret)).headers;
    expect((await create({ name: "D", scopes: ["trips:read"] }, device)).status).toBe(403);
  });
});

describe("changing a service account over /v1/idp/clients", () => {
  const made = async (scopes = ["trips:read"]) => {
    const res = await create({ name: "Changed", scopes });
    return {
      clientId: (res.body.client as Json).clientId as string,
      secret: res.body.clientSecret as string,
      principalId: res.body.principalId as string,
    };
  };

  it("disable and enable change both halves, audited as the service-account commands", async () => {
    const sa = await made();
    const { result: off, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/clients/${sa.clientId}/disable`, owner),
    );
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({
      client: { status: "disabled", principalStatus: "disabled" },
      principal: { id: sa.principalId, status: "disabled" },
      changed: true,
    });
    expect(rows).toMatchObject([
      {
        command: "idp service-account disable",
        osUser: "(api)",
        actorPrincipalId: ownerId,
        detail: { principalId: sa.principalId, principalBefore: "active", changed: true },
      },
    ]);
    expect(await tokenStatus(sa.clientId, sa.secret)).toBe(401);
    const on = await call("POST", `/v1/idp/clients/${sa.clientId}/enable`, owner);
    expect(on.body).toMatchObject({ principal: { id: sa.principalId, status: "active" }, changed: true });
    expect(await tokenStatus(sa.clientId, sa.secret)).toBe(200);
  });

  it("rotate-secret answers a new secret once and refuses Idempotency-Key", async () => {
    const sa = await made();
    const keyed = await call("POST", `/v1/idp/clients/${sa.clientId}/rotate-secret`, owner, undefined, {
      "idempotency-key": "r-1",
    });
    expect(keyed.status).toBe(400);
    const { result, rows } = await auditDuring(t, () =>
      call("POST", `/v1/idp/clients/${sa.clientId}/rotate-secret`, owner),
    );
    expect(result.status).toBe(200);
    expect(result.res.headers.get("cache-control")).toBe("no-store");
    const fresh = result.body.clientSecret as string;
    expect(rows).toMatchObject([{ command: "idp service-account rotate-secret", result: "ok" }]);
    expect(await tokenStatus(sa.clientId, sa.secret)).toBe(401);
    expect(await tokenStatus(sa.clientId, fresh)).toBe(200);
  });

  it("delete removes the client and retires the principal", async () => {
    const sa = await made();
    const { result, rows } = await auditDuring(t, () =>
      call("DELETE", `/v1/idp/clients/${sa.clientId}`, owner),
    );
    expect(result.status).toBe(204);
    expect(rows).toMatchObject([
      { command: "idp service-account delete", detail: { principalId: sa.principalId } },
    ]);
    expect(await row(sa.clientId)).toBeUndefined();
    const [principal] = await t.db.select().from(principalTable).where(eq(principalTable.id, sa.principalId));
    expect(principal).toMatchObject({ status: "disabled", issuer: "unlinked" });
  });

  it("needs a caller that covers the account, for every change", async () => {
    const sa = await made(["trips:read", "pay:write"]);
    const narrowed = (await accessTokenFor(t, "olive", [SCOPE.systemAdmin, SCOPE.tripsRead])).headers;
    for (const [method, path] of [
      ["POST", `/v1/idp/clients/${sa.clientId}/disable`],
      ["POST", `/v1/idp/clients/${sa.clientId}/enable`],
      ["POST", `/v1/idp/clients/${sa.clientId}/rotate-secret`],
      ["DELETE", `/v1/idp/clients/${sa.clientId}`],
    ] as const) {
      const res = await call(method, path, narrowed);
      expect(res.status, path).toBe(403);
      expect(res.body.requiredScope, path).toBe("olliefms:pay:write");
    }
    expect(await row(sa.clientId)).toMatchObject({ disabled: false, clientSecret: hashSecret(sa.secret) });
  });
});

describe("GET /v1/idp/clients", () => {
  it("filters by kind and pages in creation order", async () => {
    await call("POST", "/v1/idp/clients", owner, { name: "Web", redirectUris: ["https://w.example.com/cb"] });
    const services = await call("GET", "/v1/idp/clients?kind=service", owner);
    expect(services.status).toBe(200);
    const items = services.body.items as Json[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((c) => c.kind === "service" && typeof c.principalId === "string")).toBe(true);
    const interactive = await call("GET", "/v1/idp/clients?kind=interactive", owner);
    expect(
      (interactive.body.items as Json[]).every((c) => c.kind === "interactive" && !("principalId" in c)),
    ).toBe(true);
    expect((await call("GET", "/v1/idp/clients?kind=other", owner)).status).toBe(400);
    const all = (await call("GET", "/v1/idp/clients?limit=200", owner)).body.items as Json[];
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: Awaited<ReturnType<typeof call>> = await call(
        "GET",
        `/v1/idp/clients?limit=2${cursor ? `&cursor=${cursor}` : ""}`,
        owner,
      );
      expect((res.body.items as Json[]).length).toBeLessThanOrEqual(2);
      seen.push(...(res.body.items as Json[]).map((c) => c.clientId as string));
      cursor = res.body.nextCursor as string | null;
    } while (cursor);
    expect(seen).toEqual(all.map((c) => c.clientId));
    expect((await call("GET", "/v1/idp/clients?cursor=nope", owner)).status).toBe(400);
  });
});

describe("review fixes (S1, minors)", () => {
  // A service account's own token, as an integration gets it.
  async function serviceToken(scopes: string[]) {
    const made = await create({ name: "Caller", scopes, allowPrivileged: true });
    const clientId = (made.body.client as Json).clientId as string;
    const secret = made.body.clientSecret as string;
    const res = await t.app.request("/idp/oauth2/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`,
      },
      body: new URLSearchParams({ grant_type: "client_credentials", resource: RESOURCE }).toString(),
    });
    const token = ((await res.json()) as { access_token: string }).access_token;
    return {
      clientId,
      principalId: made.body.principalId as string,
      headers: { authorization: `Bearer ${token}` },
    };
  }
  const firstParty = (scopes: string[] | null, headers: Record<string, string>) =>
    call("POST", "/v1/idp/clients", headers, {
      name: "First",
      redirectUris: ["https://first.example.com/cb"],
      firstParty: true,
      scopes,
    });

  it("a first-party client needs a caller covering its scopes, every scope a person holds for none", async () => {
    const narrowed = (await accessTokenFor(t, "olive", [SCOPE.systemAdmin])).headers;
    const any = await firstParty(null, narrowed);
    expect(any.status).toBe(403);
    expect(any.body.type).toBe(`${TYPE}insufficient_scope`);
    const listed = await firstParty(["openid", "olliefms:trips:read"], narrowed);
    expect(listed.status).toBe(403);
    expect(listed.body.requiredScope).toBe("olliefms:trips:read");
    const sa = await serviceToken(["system:admin"]);
    expect((await firstParty(null, sa.headers)).status).toBe(403);
    // A third-party client asks its users' consent: system:admin is enough.
    expect(
      (
        await call("POST", "/v1/idp/clients", sa.headers, {
          name: "Third",
          redirectUris: ["https://t.example.com/cb"],
        })
      ).status,
    ).toBe(201);
    expect((await firstParty(null, owner)).status).toBe(201);
  });

  it("a service account administers through HTTP with its registration now, and not after its client is disabled", async () => {
    const sa = await serviceToken(["system:admin", "trips:read"]);
    const made = await create({ name: "By a service", scopes: ["trips:read"] }, sa.headers);
    expect(made.status).toBe(201);
    const { rows } = await auditDuring(t, () => call("GET", "/v1/idp/clients?kind=service", sa.headers));
    expect(rows).toEqual([]);
    await t.db.update(oauthClient).set({ disabled: true }).where(eq(oauthClient.clientId, sa.clientId));
    const after = await create({ name: "Too late", scopes: ["trips:read"] }, sa.headers);
    expect(after.status).toBe(403);
    expect(after.body.type).toBe(`${TYPE}principal_disabled`);
  });

  it("a service account cannot disable or delete itself", async () => {
    const sa = await serviceToken(["system:admin", "trips:read"]);
    for (const [method, path] of [
      ["POST", `/v1/idp/clients/${sa.clientId}/disable`],
      ["DELETE", `/v1/idp/clients/${sa.clientId}`],
    ] as const) {
      const res = await call(method, path, sa.headers);
      expect(res.status, path).toBe(409);
      expect(res.body.type).toBe(`${TYPE}cannot_disable_self`);
    }
    expect((await row(sa.clientId))?.disabled).toBe(false);
  });

  it("refuses a backlog scope no role or service account may hold", async () => {
    const res = await create({ name: "Nobody's", scopes: [BACKLOG_SCOPE] });
    expect(res.status).toBe(422);
    expect(res.body.type).toBe(`${TYPE}unavailable-scope`);
  });
});
