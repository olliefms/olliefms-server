import { and, eq } from "drizzle-orm";
import { decodeJwt, decodeProtectedHeader } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BUILTIN_ISSUER, findPrincipalBySubject, setStatus } from "../../src/core/auth/directory.js";
import { oauthClient, oauthClientResource } from "../../src/db/schema/idp.js";
import { adminAudit, principal as principalTable, pushSubscription } from "../../src/db/schema/index.js";
import { entitlementOf } from "../../src/idp/authority.js";
import { checkSigningKey } from "../../src/idp/keys.js";
import { hashSecret } from "../../src/idp/secrets.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { BACKLOG_SCOPE } from "../helpers/backlogScope.js";
import { assertCleanOutput, auditDuring, cli } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Service accounts (plan §5.1.2, §7.2 Admin CLI and Machine access):
// `olliefms idp service-account …`, the client_credentials grant they use, and
// what disabling, rotating and deleting one does to its tokens.

const RESOURCE = "http://localhost:3000";
const ISSUER = `${RESOURCE}/idp`;
const HEARTBEAT_MS = 300;
const PASSWORD = "correct horse battery";

let t: TestApp;

type Made = { clientId: string; clientSecret: string; principalId: string; scopes: string[] };

const basic = (clientId: string, secret: string) =>
  `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}`;

async function create(args: string[]): Promise<Made> {
  const res = await cli(t, ["idp", "service-account", "create", ...args, "--json"]);
  if (res.code !== 0) throw new Error(`create: ${res.code} ${res.stdout} ${res.stderr}`);
  return res.json() as Made;
}

async function tokenRequest(
  form: Record<string, string>,
  auth: { clientId: string; secret: string; method?: "basic" | "post" },
) {
  const body = new URLSearchParams({ grant_type: "client_credentials", ...form });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (auth.method === "post") {
    body.set("client_id", auth.clientId);
    body.set("client_secret", auth.secret);
  } else {
    headers.authorization = basic(auth.clientId, auth.secret);
  }
  const res = await t.app.request("/idp/oauth2/token", { method: "POST", headers, body: body.toString() });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const token = async (made: Made, form: Record<string, string> = {}) => {
  const res = await tokenRequest(
    { resource: RESOURCE, ...form },
    { clientId: made.clientId, secret: made.clientSecret },
  );
  if (res.status !== 200) throw new Error(`token: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.access_token as string;
};

const me = (access: string) => t.app.request("/v1/me", { headers: { authorization: `Bearer ${access}` } });

const clientRow = async (clientId: string) =>
  (await t.db.select().from(oauthClient).where(eq(oauthClient.clientId, clientId)))[0];
const principalRow = async (id: string) =>
  (await t.db.select().from(principalTable).where(eq(principalTable.id, id)))[0];

// Reads a stream until it ends. False when it is still open after the budget.
async function endsWithin(res: Response, budgetMs: number): Promise<boolean> {
  if (!res.body) throw new Error("no response body");
  const reader = res.body.getReader();
  const deadline = Date.now() + budgetMs;
  try {
    while (Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), deadline - Date.now());
        }),
      ]);
      clearTimeout(timer);
      if (chunk === "timeout") return false;
      if (chunk.done) return true;
    }
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

beforeAll(async () => {
  t = await testApp({}, { sseHeartbeatMs: HEARTBEAT_MS });
  if (!t.authServer) throw new Error("built-in mode");
  await checkSigningKey(t.authServer, t.config);
});
afterAll(async () => {
  await t.stop();
});

describe("idp service-account create", () => {
  it("needs an explicit --scope list of catalog names, never echoing a bad one", async () => {
    const before = await t.db.select().from(oauthClient);
    for (const scopes of [[], ["*"], ["trips:*"], ["all"], ["openid"], ["offline_access"], ["nope:read"]]) {
      const res = await cli(t, [
        "idp",
        "service-account",
        "create",
        "--name",
        "Bad",
        ...scopes.flatMap((s) => ["--scope", s]),
      ]);
      expect(res.code, scopes.join(",")).toBe(2);
      for (const s of scopes) if (s !== "all") expect(res.stderr).not.toContain(s);
    }
    expect((await cli(t, ["idp", "service-account", "create", "--scope", "trips:read"])).code).toBe(2);
    expect(await t.db.select().from(oauthClient)).toHaveLength(before.length);
  });

  it("refuses backlog and retired scopes (exit 4 unavailable-scope), audited", async () => {
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["idp", "service-account", "create", "--name", "Nobody", "--scope", BACKLOG_SCOPE, "--json"]),
    );
    expect(result.code).toBe(4);
    expect(result.stdout + result.stderr).toContain('"reason":"unavailable-scope"');
    expect(rows).toMatchObject([{ command: "idp service-account create", result: "refused" }]);
  });

  it("refuses system:admin and users:write without --allow-privileged, and takes them with it", async () => {
    for (const scope of ["system:admin", "olliefms:users:write"]) {
      const res = await cli(t, [
        "idp",
        "service-account",
        "create",
        "--name",
        "P",
        "--scope",
        scope,
        "--json",
      ]);
      expect(res.code, scope).toBe(4);
      expect(res.stdout + res.stderr).toContain('"reason":"privileged-scope"');
    }
    const made = await create(["--name", "Admin bot", "--scope", "system:admin", "--allow-privileged"]);
    expect(made.scopes).toEqual(["olliefms:system:admin"]);
  });

  it("creates the client and its principal together, prints the secret once and stores only its hash", async () => {
    const { result, rows } = await auditDuring(t, () =>
      cli(t, [
        "idp",
        "service-account",
        "create",
        "--name",
        "Telematics",
        "--scope",
        "positions:write",
        "--scope",
        "olliefms:trips:read",
        "--scope",
        "trips:read",
        "--description",
        "secret plans for joe@example.com",
      ]),
    );
    expect(result.code).toBe(0);
    const secret = /secret: (\S+)/.exec(result.stdout)?.[1] as string;
    expect(secret).toBeTruthy();
    expect(result.stdout).toContain("shown once");
    expect(result.stdout).toContain(
      `token: POST ${ISSUER}/oauth2/token grant_type=client_credentials resource=${RESOURCE}`,
    );
    const clientId = /service account (\S+)/.exec(result.stdout)?.[1] as string;
    const stored = await clientRow(clientId);
    expect(stored).toMatchObject({
      kind: "service",
      clientSecret: hashSecret(secret),
      tokenEndpointAuthMethod: "client_secret_basic",
      grantTypes: ["client_credentials"],
      clientCredentialsScopes: ["olliefms:positions:write", "olliefms:trips:read"],
      description: "secret plans for joe@example.com",
    });
    expect(
      await t.db.select().from(oauthClientResource).where(eq(oauthClientResource.clientId, clientId)),
    ).toMatchObject([{ resourceId: RESOURCE }]);
    const principal = await findPrincipalBySubject(t.db, BUILTIN_ISSUER, clientId);
    expect(principal).toMatchObject({ kind: "service", status: "active", displayName: "Telematics" });
    expect(result.stdout).toContain(principal?.id as string);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ command: "idp service-account create", result: "ok", target: clientId });
    expect(rows[0]?.detail).toMatchObject({
      name: "Telematics",
      clientId,
      principalId: principal?.id,
      scopes: ["olliefms:positions:write", "olliefms:trips:read"],
      allowPrivileged: false,
      authMethod: "client_secret_basic",
    });
    const audit = JSON.stringify(rows);
    expect(audit).not.toContain(secret);
    expect(audit).not.toContain(hashSecret(secret));
    expect(audit).not.toContain("secret plans");
    // The secret appears once in the output.
    expect(result.stdout.split(secret)).toHaveLength(2);
  });

  it("rolls the client back when its principal cannot be written", async () => {
    const before = (await t.db.select().from(oauthClient)).length;
    // A principal already holding the pair the next client would take is
    // impossible to arrange (the id is random), so make every insert fail.
    await t.db.execute(
      "create or replace function refuse_principal() returns trigger language plpgsql as $$ begin raise exception 'no'; end $$" as never,
    );
    await t.db.execute(
      "create trigger refuse_principal before insert on principal for each row execute function refuse_principal()" as never,
    );
    try {
      const res = await cli(t, [
        "idp",
        "service-account",
        "create",
        "--name",
        "Half",
        "--scope",
        "trips:read",
      ]);
      expect(res.code).toBe(1);
      assertCleanOutput(res.stdout + res.stderr);
    } finally {
      await t.db.execute("drop trigger refuse_principal on principal" as never);
    }
    expect(await t.db.select().from(oauthClient)).toHaveLength(before);
  });
});

describe("idp service-account list", () => {
  it("shows the accounts with their principal and last use, never a secret", async () => {
    const made = await create(["--name", "Lister", "--scope", "trips:read", "--description", "listed"]);
    const listed = await cli(t, ["idp", "service-account", "list", "--json"]);
    expect(listed.code).toBe(0);
    const item = listed
      .json()
      .serviceAccounts.find((s: { clientId: string }) => s.clientId === made.clientId);
    expect(item).toEqual({
      clientId: made.clientId,
      name: "Lister",
      description: "listed",
      authMethod: "client_secret_basic",
      scopes: ["olliefms:trips:read"],
      status: "enabled",
      principalId: made.principalId,
      principalStatus: "active",
      createdAt: expect.any(String),
      lastUsedAt: null,
    });
    expect(listed.stdout).not.toContain(made.clientSecret);
    expect(listed.stdout).not.toContain(hashSecret(made.clientSecret));
    const text = await cli(t, ["idp", "service-account", "list"]);
    expect(text.stdout).toMatch(/CLIENT\s+NAME\s+SCOPES\s+STATUS\s+PRINCIPAL\s+CREATED\s+LAST USED/);
    expect(text.stdout).toContain("trips:read");
    expect(text.stdout).not.toContain(made.clientSecret);
    const disabled = await cli(t, ["idp", "service-account", "list", "--status", "disabled", "--json"]);
    expect(
      disabled.json().serviceAccounts.some((s: { clientId: string }) => s.clientId === made.clientId),
    ).toBe(false);
    // Only service accounts.
    const kinds = await t.db
      .select({ kind: oauthClient.kind, clientId: oauthClient.clientId })
      .from(oauthClient);
    const listedIds = new Set(listed.json().serviceAccounts.map((s: { clientId: string }) => s.clientId));
    for (const row of kinds) expect(listedIds.has(row.clientId)).toBe(row.kind === "service");
  });
});

describe("machine access", () => {
  let made: Made;
  beforeAll(async () => {
    made = await create([
      "--name",
      "Machine",
      "--scope",
      "trips:read",
      "--scope",
      "events:read",
      "--scope",
      "stops:read:self",
    ]);
  });

  it("gets a token by client_credentials whose claims are as documented", async () => {
    const res = await tokenRequest(
      { resource: RESOURCE },
      { clientId: made.clientId, secret: made.clientSecret },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token_type: "Bearer", expires_in: expect.any(Number) });
    expect(res.body.refresh_token).toBeUndefined();
    expect(res.body.id_token).toBeUndefined();
    const access = res.body.access_token as string;
    expect(decodeProtectedHeader(access)).toMatchObject({ typ: "at+jwt", kid: expect.any(String) });
    const claims = decodeJwt(access);
    expect(claims).toMatchObject({
      iss: ISSUER,
      sub: made.clientId,
      client_id: made.clientId,
      azp: made.clientId,
      scope: "olliefms:trips:read olliefms:events:read olliefms:stops:read:self",
      scp: ["olliefms:trips:read", "olliefms:events:read", "olliefms:stops:read:self"],
    });
    expect([claims.aud].flat()).toEqual([RESOURCE]);
    expect(claims.sid).toBeUndefined();
    expect(claims.exp).toBe((claims.iat as number) + (t.config.idp?.accessTokenTtlSeconds ?? 0));
    expect(claims.nbf).toBeDefined();
    expect(claims.jti).toBeDefined();
  });

  it("honours a requested subset and refuses what it may not have", async () => {
    const subset = decodeJwt(await token(made, { scope: "olliefms:trips:read" }));
    expect(subset.scp).toEqual(["olliefms:trips:read"]);
    for (const scope of ["olliefms:trips:write", "openid", "offline_access"]) {
      const res = await tokenRequest(
        { resource: RESOURCE, scope },
        { clientId: made.clientId, secret: made.clientSecret },
      );
      expect(res.status, scope).toBe(400);
      expect(res.body.error, scope).toBe("invalid_scope");
    }
    const noResource = await tokenRequest({}, { clientId: made.clientId, secret: made.clientSecret });
    expect(noResource.body.error).toBe("invalid_target");
  });

  it("authenticates by its registered method only", async () => {
    const post = await create([
      "--name",
      "Poster",
      "--scope",
      "trips:read",
      "--auth-method",
      "client_secret_post",
    ]);
    const viaPost = await tokenRequest(
      { resource: RESOURCE },
      { clientId: post.clientId, secret: post.clientSecret, method: "post" },
    );
    expect(viaPost.status).toBe(200);
    const viaBasic = await tokenRequest(
      { resource: RESOURCE },
      { clientId: post.clientId, secret: post.clientSecret },
    );
    expect(viaBasic.body.error).toBe("invalid_client");
    const basicViaPost = await tokenRequest(
      { resource: RESOURCE },
      { clientId: made.clientId, secret: made.clientSecret, method: "post" },
    );
    expect(basicViaPost.body.error).toBe("invalid_client");
    expect(
      (
        await cli(t, [
          "idp",
          "service-account",
          "create",
          "--name",
          "X",
          "--scope",
          "trips:read",
          "--auth-method",
          "none",
        ])
      ).code,
    ).toBe(2);
  });

  it("is labelled service by the core, works on /v1/me and reaches no :self records", async () => {
    const res = await me(await token(made));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ id: made.principalId, kind: "service", driverProfileId: null });
  });

  it("records the last use", async () => {
    await token(made);
    expect((await clientRow(made.clientId))?.lastUsedAt).toBeInstanceOf(Date);
  });
});

describe("rotate, disable, enable and delete", () => {
  it("rotate-secret refuses the old secret at once; the new one works", async () => {
    const made = await create(["--name", "Rotator", "--scope", "trips:read"]);
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["idp", "service-account", "rotate-secret", made.clientId, "--json"]),
    );
    expect(result.code).toBe(0);
    const fresh = result.json().clientSecret as string;
    expect(rows).toMatchObject([
      { command: "idp service-account rotate-secret", result: "ok", target: made.clientId },
    ]);
    expect(JSON.stringify(rows)).not.toContain(fresh);
    const old = await tokenRequest(
      { resource: RESOURCE },
      { clientId: made.clientId, secret: made.clientSecret },
    );
    expect(old.body.error).toBe("invalid_client");
    expect(
      (await tokenRequest({ resource: RESOURCE }, { clientId: made.clientId, secret: fresh })).status,
    ).toBe(200);
  });

  it("disable refuses new tokens, refuses one already issued, ends a stream; enable restores both", async () => {
    const made = await create(["--name", "Switch", "--scope", "events:read"]);
    const access = await token(made);
    const stream = await t.app.request("/v1/events/stream", {
      headers: { authorization: `Bearer ${access}` },
    });
    expect(stream.status).toBe(200);
    await new Promise((resolve) => setImmediate(resolve));
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["idp", "service-account", "disable", made.clientId, "--json"]),
    );
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({
      clientId: made.clientId,
      status: "disabled",
      principalStatus: "disabled",
    });
    expect(rows).toMatchObject([
      { command: "idp service-account disable", result: "ok", target: made.clientId },
    ]);
    expect(rows[0]?.detail).toMatchObject({
      principalId: made.principalId,
      principalBefore: "active",
      changed: true,
    });
    expect(await endsWithin(stream, HEARTBEAT_MS + 200)).toBe(true);
    const refused = await tokenRequest(
      { resource: RESOURCE },
      { clientId: made.clientId, secret: made.clientSecret },
    );
    expect(refused.body.error).toBe("invalid_client");
    const used = await me(access);
    expect(used.status).toBe(403);
    expect(((await used.json()) as { type: string }).type).toMatch(/principal_disabled$/);
    const on = await cli(t, ["idp", "service-account", "enable", made.clientId, "--json"]);
    expect(on.json()).toMatchObject({ status: "enabled", principalStatus: "active" });
    expect((await me(access)).status).toBe(200);
    expect((await me(await token(made))).status).toBe(200);
  });

  it("enable brings back a principal disabled on its own", async () => {
    const made = await create(["--name", "Halves", "--scope", "trips:read"]);
    await setStatus(t.db, made.principalId, "disabled");
    await t.db.insert(pushSubscription).values({
      principalId: made.principalId,
      endpoint: "https://fcm.googleapis.com/fcm/send/halves",
      p256dh: "x",
      auth: "x",
      // Push from before does not come back with it.
    expect(
      await t.db.select().from(pushSubscription).where(eq(pushSubscription.principalId, made.principalId)),
    ).toEqual([]);
  });
    const on = await auditDuring(t, () =>
      cli(t, ["idp", "service-account", "enable", made.clientId, "--json"]),
    );
    expect(on.result.json()).toMatchObject({ status: "enabled", principalStatus: "active" });
    expect(on.rows[0]?.detail).toMatchObject({ principalBefore: "disabled", changed: true });
  });

  it("principal disable alone withholds new tokens (unauthorized_client) and refuses old ones", async () => {
    const made = await create(["--name", "Killed", "--scope", "trips:read"]);
    const access = await token(made);
    expect((await cli(t, ["principal", "disable", made.principalId])).code).toBe(0);
    const res = await tokenRequest(
      { resource: RESOURCE },
      { clientId: made.clientId, secret: made.clientSecret },
    );
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: "unauthorized_client",
      error_description: "the service account is disabled",
    });
    expect((await me(access)).status).toBe(403);
    expect((await cli(t, ["principal", "enable", made.principalId])).code).toBe(0);
    expect((await me(await token(made))).status).toBe(200);
  });

  it("delete removes the client and retires the principal; principal enable revives nothing", async () => {
    const made = await create(["--name", "Gone", "--scope", "trips:read"]);
    const access = await token(made);
    const { result, rows } = await auditDuring(t, () =>
      cli(t, ["idp", "service-account", "delete", made.clientId, "--json"]),
    );
    expect(result.code).toBe(0);
    expect(result.json()).toMatchObject({
      clientId: made.clientId,
      principalId: made.principalId,
      deleted: true,
    });
    expect(rows).toMatchObject([
      { command: "idp service-account delete", result: "ok", target: made.clientId },
    ]);
    expect(rows[0]?.detail).toMatchObject({ principalId: made.principalId, scopes: ["olliefms:trips:read"] });
    expect(await clientRow(made.clientId)).toBeUndefined();
    expect(await principalRow(made.principalId)).toMatchObject({ status: "disabled", issuer: "unlinked" });
    // No principal holds (builtin, client id) any more.
    const gone = async () => {
      const res = await me(access);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { type: string }).type).toMatch(/principal_not_provisioned$/);
    };
    await gone();
    expect((await cli(t, ["principal", "enable", made.principalId])).code).toBe(0);
    await gone();
  });

  it("answers exit 3 for a client that is not a service account, and refuses a bad id unechoed", async () => {
    const web = (
      await cli(t, [
        "idp",
        "client",
        "add",
        "--name",
        "Web",
        "--redirect-uri",
        "https://w.example.com/cb",
        "--json",
      ])
    ).json();
    for (const verb of ["disable", "enable", "rotate-secret", "delete"]) {
      const res = await auditDuring(t, () =>
        cli(t, ["idp", "service-account", verb, web.clientId, "--json"]),
      );
      expect(res.result.code, verb).toBe(3);
      expect(res.result.stdout + res.result.stderr).toContain('"reason":"service-account-not-found"');
      expect(res.rows).toMatchObject([
        { command: `idp service-account ${verb}`, result: "refused", target: null },
      ]);
      const odd = await cli(t, ["idp", "service-account", verb, "not a client!"]);
      expect(odd.code).toBe(2);
      expect(odd.stderr).not.toContain("not a client!");
    }
    expect((await clientRow(web.clientId))?.disabled).toBe(false);
  });

  it("refuses a service account whose principal is gone (exit 4 service-principal-missing)", async () => {
    const made = await create(["--name", "Orphan", "--scope", "trips:read"]);
    await t.db
      .update(principalTable)
      .set({ issuer: "unlinked", subject: made.principalId })
      .where(eq(principalTable.id, made.principalId));
    const res = await cli(t, ["idp", "service-account", "disable", made.clientId, "--json"]);
    expect(res.code).toBe(4);
    expect(res.stdout + res.stderr).toContain('"reason":"service-principal-missing"');
    expect((await clientRow(made.clientId))?.disabled).toBe(false);
    // It can still be deleted, and the other principal is left alone.
    const gone = await cli(t, ["idp", "service-account", "delete", made.clientId, "--json"]);
    expect(gone.json()).toMatchObject({ deleted: true, principalId: null });
    expect(await clientRow(made.clientId)).toBeUndefined();
    expect(await principalRow(made.principalId)).toMatchObject({ status: "active", issuer: "unlinked" });
  });
});

describe("discovery", () => {
  it("advertises client_credentials only while an enabled service account exists", async () => {
    const grants = async () =>
      (
        (await (await t.app.request("/idp/.well-known/openid-configuration")).json()) as Record<
          string,
          unknown
        >
      ).grant_types_supported as string[];
    for (const row of await t.db.select().from(oauthClient).where(eq(oauthClient.kind, "service"))) {
      await cli(t, ["idp", "service-account", "delete", row.clientId]);
    }
    expect(await grants()).not.toContain("client_credentials");
    const made = await create(["--name", "Advertised", "--scope", "trips:read"]);
    expect(await grants()).toContain("client_credentials");
    await cli(t, ["idp", "service-account", "disable", made.clientId]);
    expect(await grants()).not.toContain("client_credentials");
  });
});

describe("entitlement of a service principal", () => {
  it("is its enabled client's scopes, and none when the client or principal is not usable", async () => {
    const made = await create(["--name", "Entitled", "--scope", "trips:read", "--scope", "positions:write"]);
    const entitled = () =>
      t.db.transaction((tx) => entitlementOf(tx, made.principalId, "olliefms:"), {
        isolationLevel: "read committed",
      });
    expect(await entitled()).toEqual(["trips:read", "positions:write"]);
    await t.db.update(oauthClient).set({ disabled: true }).where(eq(oauthClient.clientId, made.clientId));
    expect(await entitled()).toBeNull();
    await t.db.update(oauthClient).set({ disabled: false }).where(eq(oauthClient.clientId, made.clientId));
    await setStatus(t.db, made.principalId, "disabled");
    expect(await entitled()).toBeNull();
    await setStatus(t.db, made.principalId, "active");
    await cli(t, ["idp", "service-account", "delete", made.clientId]);
    expect(await entitled()).toBeNull();
  });
});

describe("a service principal as the target of /v1/principals", () => {
  it("needs a caller that covers its client's scopes, disabled or not", async () => {
    await createUser(t, {
      username: "dora",
      password: PASSWORD,
      roles: ["dispatcher"],
      extraScopes: ["users:write"],
    });
    const dispatcher = (await accessTokenFor(t, "dora")).headers;
    const made = await create(["--name", "Wide", "--scope", "trips:read", "--scope", "pay:write"]);
    const post = (verb: string) =>
      t.app.request(`/v1/principals/${made.principalId}/${verb}`, { method: "POST", headers: dispatcher });
    const off = await post("disable");
    expect(off.status).toBe(403);
    expect(((await off.json()) as { requiredScope?: string }).requiredScope).toBe("olliefms:pay:write");
    await setStatus(t.db, made.principalId, "disabled");
    const on = await post("enable");
    expect(on.status).toBe(403);
    expect(((await on.json()) as { requiredScope?: string }).requiredScope).toBe("olliefms:pay:write");
    const narrow = await create(["--name", "Narrow", "--scope", "trips:read"]);
    const ok = await t.app.request(`/v1/principals/${narrow.principalId}/disable`, {
      method: "POST",
      headers: dispatcher,
    });
    expect(ok.status).toBe(200);
    const rows = await t.db
      .select()
      .from(adminAudit)
      .where(and(eq(adminAudit.command, "principal disable"), eq(adminAudit.target, narrow.principalId)));
    expect(rows).toHaveLength(1);
  });
});

describe("review fixes (S2, minors)", () => {
  it("lets a person who covers the rest change a service account holding positions:write", async () => {
    await createUser(t, { username: "fran", password: PASSWORD, roles: ["fleet_manager"] });
    const fleet = (await accessTokenFor(t, "fran")).headers;
    const made = await create(["--name", "Telemetry", "--scope", "positions:write", "--scope", "trips:read"]);
    const off = await t.app.request(`/v1/principals/${made.principalId}/disable`, {
      method: "POST",
      headers: fleet,
    });
    expect(off.status).toBe(200);
    // Its client is enabled, so enabling the principal is allowed.
    const on = await t.app.request(`/v1/principals/${made.principalId}/enable`, {
      method: "POST",
      headers: fleet,
    });
    expect(on.status).toBe(200);
  });

  it("refuses to enable a service principal whose client is disabled (HTTP 409, CLI exit 4)", async () => {
    const owner =
      (await createUser(t, { username: "otto", password: PASSWORD, roles: ["owner"] })) &&
      (await accessTokenFor(t, "otto")).headers;
    const made = await create(["--name", "Half", "--scope", "trips:read"]);
    await cli(t, ["idp", "service-account", "disable", made.clientId]);
    const res = await t.app.request(`/v1/principals/${made.principalId}/enable`, {
      method: "POST",
      headers: owner,
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("service-account enable");
    const viaCli = await cli(t, ["principal", "enable", made.principalId, "--json"]);
    expect(viaCli.code).toBe(4);
    expect(viaCli.stdout + viaCli.stderr).toContain('"reason":"service-client-disabled"');
    expect(await principalRow(made.principalId)).toMatchObject({ status: "disabled" });
  });

  it("never waits on a client row another transaction holds to record a last use", async () => {
    const made = await create(["--name", "Busy", "--scope", "trips:read"]);
    const { noteUsed } = await import("../../src/idp/oauthRoutes.js");
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("select 1 from oauth_client where client_id = $1 for update", [made.clientId]);
      const done = await Promise.race([
        noteUsed(t.db, made.clientId).then(() => "done"),
        new Promise((resolve) => setTimeout(() => resolve("waited"), 2000)),
      ]);
      expect(done).toBe("done");
    } finally {
      await client.query("rollback");
      client.release();
    }
  });
});
