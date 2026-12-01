import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { type AppDeps, buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { BUILTIN_ISSUER, setStatus } from "../../src/core/auth/directory.js";
import { isSignedIn } from "../../src/core/auth/principal.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { createDb } from "../../src/db/client.js";
import { events, idempotencyKeys, principal as principalTable } from "../../src/db/schema/index.js";
import { writeEvent } from "../../src/events/journal.js";
import { registerEventVisibility } from "../../src/events/policy.js";
import { uuidv7 } from "../../src/ids.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { endPool } from "../helpers/db.js";
import { createUser, signInAs } from "../helpers/fixtures.js";
import { LocalIssuer } from "./localIssuer.js";
import { OidcProviderIssuer } from "./oidcProvider.js";

const RESOURCE = "http://localhost:3000";
const METADATA = `${RESOURCE}/.well-known/oauth-protected-resource`;
const invalid = (description: string) =>
  `Bearer error="invalid_token", error_description="${description}", resource_metadata="${METADATA}"`;
const PASSWORD = "correct horse battery";
const WIRE_SCOPES = [
  "olliefms:events:read",
  "olliefms:trips:read",
  "olliefms:maintenance:delete",
  "olliefms:rates:read",
];
const HEARTBEAT_MS = 300;

type Note = { id: string };

type App = ReturnType<typeof buildApp>;

let t: TestApp;
let provider: OidcProviderIssuer;
let local: LocalIssuer;
let ext: App;
let extLocal: App;
const touched: string[] = [];

// better-auth must never be consulted in external mode: any use throws.
const untouchable = new Proxy(
  {},
  {
    get(_target, name) {
      throw new Error(`better-auth was consulted: ${String(name)}`);
    },
  },
) as AppDeps["auth"];

function externalApp(
  issuer: string,
  options: Partial<Pick<AppDeps, "db" | "driverProfileIdFor" | "sseHeartbeatMs">> = {},
): App {
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: RESOURCE,
    RP_ID: "localhost",
    RP_ORIGIN: RESOURCE,
    OIDC_ISSUER: issuer,
  });
  return buildApp({
    db: t.db,
    auth: untouchable,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: t.eventBus,
    ...options,
  });
}

async function provision(
  issuer: string,
  subject: string,
  over: Partial<typeof principalTable.$inferInsert> = {},
): Promise<string> {
  const [row] = await t.db
    .insert(principalTable)
    .values({ kind: "user", issuer, subject, status: "active", displayName: subject, ...over })
    .returning({ id: principalTable.id });
  if (!row) throw new Error("no principal");
  return row.id;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

beforeAll(async () => {
  resetRegistry();
  registerEventVisibility("note", (p) => isSignedIn(p));
  registerAction<Note, Record<string, never>, Note>({
    resource: "notes",
    name: "touch",
    scope: SCOPE.eventsRead,
    summary: "Touch a note",
    input: z.object({}),
    output: z.object({ id: z.string() }),
    mcp: { name: "touch_note", description: "Touch a note." },
    policy: {
      listFilter: () => null,
      canRead: (p) => isSignedIn(p),
      fieldMask: () => fields<Note>()("id"),
      canAct: () => ALLOW,
    },
    load: async (_ctx, id) => internal({ id }),
    handler: async (ctx, row) => {
      touched.push(row.id);
      await writeEvent(ctx.tx, {
        type: "note.touched",
        entityKind: "note",
        entityId: row.id,
        actor: ctx.principal,
      });
      return row;
    },
  });
  t = await testApp();
  provider = await OidcProviderIssuer.start(RESOURCE, WIRE_SCOPES);
  local = await LocalIssuer.start(RESOURCE);
  ext = externalApp(provider.issuer);
  extLocal = externalApp(local.issuer, { sseHeartbeatMs: HEARTBEAT_MS });
});

afterAll(async () => {
  await provider?.stop();
  await local?.stop();
  await t?.stop();
});

describe("a real provider's tokens", () => {
  it("authenticate a provisioned user from the code flow", async () => {
    const id = await provision(provider.issuer, "alice", { username: "alice", displayName: "Alice A" });
    const token = await provider.mintAccessToken({
      subject: "alice",
      clientId: "fleet-web",
      scopes: ["olliefms:events:read", "olliefms:trips:read"],
    });
    const res = await ext.request("/v1/me", { headers: bearer(token) });
    expect(res.status).toBe(200);
    const exp = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).exp as number;
    expect(await res.json()).toEqual({
      id,
      username: "alice",
      displayName: "Alice A",
      kind: "user",
      scopes: ["olliefms:events:read", "olliefms:trips:read"],
      scopePrefix: "olliefms:",
      scopedDown: false,
      driverProfileId: null,
      expiresAt: new Date(exp * 1000).toISOString(),
      issuer: provider.issuer,
    });
    expect((await ext.request("/v1/events", { headers: bearer(token) })).status).toBe(200);
  });

  it("label a client-credentials token service", async () => {
    await provision(provider.issuer, "svc-reports", { kind: "service" });
    const token = await provider.mintClientCredentials({
      clientId: "svc-reports",
      scopes: ["olliefms:events:read"],
    });
    const res = await ext.request("/v1/me", { headers: bearer(token) });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: "service", scopes: ["olliefms:events:read"] });
  });

  it("label by sub == client_id per request, whatever the row's kind", async () => {
    // A service account the directory filed as a user is still labelled service.
    await provision(provider.issuer, "svc-sync", { kind: "user" });
    const token = await provider.mintClientCredentials({
      clientId: "svc-sync",
      scopes: ["olliefms:events:read"],
    });
    expect(await (await ext.request("/v1/me", { headers: bearer(token) })).json()).toMatchObject({
      kind: "service",
    });
    const [row] = await t.db.select().from(principalTable).where(eq(principalTable.subject, "svc-sync"));
    expect(row?.kind).toBe("user");
    expect(row?.lastSeenAt).toBeNull();
  });

  it("refuse a client-credentials token requested without a resource (opaque)", async () => {
    const token = await provider.mintClientCredentials({
      clientId: "svc-reports",
      scopes: ["olliefms:events:read"],
      resource: null,
    });
    const res = await ext.request("/v1/me", { headers: bearer(token) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalid("malformed token"));
  });

  it("refuse the ID token as a bearer", async () => {
    await provider.mintAccessToken({
      subject: "alice",
      clientId: "fleet-web",
      scopes: ["olliefms:events:read"],
    });
    const res = await ext.request("/v1/me", { headers: bearer(provider.lastIdToken) });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/invalid_token" });
  });

  it("follow a key rotation", async () => {
    await provider.rotateKeys();
    const token = await provider.mintAccessToken({
      subject: "alice",
      clientId: "fleet-web",
      scopes: ["olliefms:events:read"],
    });
    expect((await ext.request("/v1/me", { headers: bearer(token) })).status).toBe(200);
  });
});

describe("principal mapping", () => {
  it("answers 403 principal_not_provisioned for an unknown subject, with no challenge", async () => {
    const token = await local.sign({ claims: { sub: "nobody" } });
    const res = await extLocal.request("/v1/me", { headers: bearer(token) });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBeNull();
    expect(await res.json()).toMatchObject({
      type: "https://olliefms.org/problems/principal_not_provisioned",
    });
  });

  it("never matches a built-in principal or a device principal", async () => {
    const user = await createUser(t, { username: "bob.builtin", password: PASSWORD, roles: ["owner"] });
    // The built-in principal is (builtin, user id). A token with that sub finds nothing.
    const asBuiltin = await local.sign({ claims: { sub: user.id } });
    expect((await extLocal.request("/v1/me", { headers: bearer(asBuiltin) })).status).toBe(403);
    await provision("device", "truck-7", { kind: "device" });
    const asDevice = await local.sign({ claims: { sub: "truck-7" } });
    expect((await extLocal.request("/v1/me", { headers: bearer(asDevice) })).status).toBe(403);
    await provision(local.issuer, "truck-8", { kind: "device" });
    const res = await extLocal.request("/v1/me", {
      headers: bearer(await local.sign({ claims: { sub: "truck-8" } })),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      type: "https://olliefms.org/problems/principal_not_provisioned",
    });
    const [builtin] = await t.db.select().from(principalTable).where(eq(principalTable.id, user.id));
    expect(builtin?.issuer).toBe(BUILTIN_ISSUER);
  });

  it("refuses a disabled principal with 403 at once, and admits it again when enabled", async () => {
    const id = await provision(local.issuer, "carol");
    local.now = Date.now();
    const token = await local.sign({ claims: { sub: "carol" } });
    expect((await extLocal.request("/v1/me", { headers: bearer(token) })).status).toBe(200);
    await setStatus(t.db, id, "disabled");
    const res = await extLocal.request("/v1/me", { headers: bearer(token) });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/principal_disabled" });
    await setStatus(t.db, id, "active");
    expect((await extLocal.request("/v1/me", { headers: bearer(token) })).status).toBe(200);
  });

  it("lets a token with no catalog scope ask /v1/me, and answers 403 elsewhere", async () => {
    await provision(local.issuer, "dave");
    local.now = Date.now();
    const token = await local.sign({ claims: { sub: "dave", scope: "openid trips:read roles:owner" } });
    const me = await extLocal.request("/v1/me", { headers: bearer(token) });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ scopes: [] });
    expect((await extLocal.request("/v1/events", { headers: bearer(token) })).status).toBe(403);
  });
});

describe("refusals", () => {
  it("answers a bad token on a protected route with 401 invalid_token and a fixed description", async () => {
    local.now = Date.now() - 3600_000;
    const expired = await local.sign({ claims: { sub: "carol", secretmarker: "do-not-echo" } });
    local.now = Date.now();
    const res = await extLocal.request("/v1/events", { headers: bearer(expired) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalid("token expired"));
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      type: "https://olliefms.org/problems/invalid_token",
      title: "Invalid Token",
      status: 401,
      detail: "token expired",
    });
    expect(text).not.toContain(expired.split(".")[1]);
    expect(text).not.toContain("do-not-echo");
  });

  it("answers no credential with the plain 401", async () => {
    const res = await extLocal.request("/v1/me");
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/unauthenticated" });
  });

  it("leaves public routes reachable with a bad token", async () => {
    for (const path of ["/v1/system/version", "/v1/system/health", "/openapi.json", "/llms.txt"]) {
      expect((await extLocal.request(path, { headers: bearer("a.b.c") })).status, path).toBe(200);
    }
  });

  it("refuses every legacy credential", async () => {
    // A real session, minted by the built-in app on the same database.
    await createUser(t, { username: "erin.owner", password: PASSWORD, roles: ["owner"] });
    const { token: sessionToken, headers } = await signInAs(t, "erin.owner", PASSWORD);
    expect((await t.app.request("/v1/me", { headers })).status).toBe(200);

    // A bearer with the removed API keys' prefix is a token like any other bad
    // one. ext throws on any use of better-auth.
    for (const value of [sessionToken, "olld_anything"]) {
      const res = await ext.request("/v1/me", { headers: bearer(value) });
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(
        `Bearer error="invalid_token", error_description="malformed token", resource_metadata="${METADATA}"`,
      );
      expect(await res.json()).toMatchObject({ type: "https://olliefms.org/problems/invalid_token" });
    }
    const cookie = await ext.request("/v1/me", {
      headers: { cookie: `better-auth.session_token=${sessionToken}` },
    });
    expect(cookie.status).toBe(401);
    expect(await cookie.json()).toMatchObject({ type: "https://olliefms.org/problems/unauthenticated" });
    const basic = await ext.request("/v1/me", { headers: { authorization: "Basic dTpw" } });
    expect(basic.status).toBe(401);
  });

  it("mounts none of the built-in account routes", async () => {
    await provision(local.issuer, "frank");
    local.now = Date.now();
    const h = bearer(
      await local.sign({ claims: { sub: "frank", scope: "olliefms:users:write olliefms:users:read" } }),
    );
    const id = uuidv7();
    const probes: Array<[string, string]> = [
      ["POST", "/v1/auth/sign-in"],
      ["POST", "/v1/auth/sign-in/username"],
      ["POST", "/v1/auth/sign-in/email"],
      ["GET", "/v1/auth/get-session"],
      ["POST", "/v1/auth/sign-out"],
      ["GET", "/v1/auth/passkey/list-user-passkeys"],
      ["GET", "/v1/auth/passkey/generate-register-options"],
      ["GET", `/v1/users/${id}/credentials`],
      ["DELETE", `/v1/users/${id}/credentials/c`],
    ];
    for (const [method, path] of probes) {
      for (const headers of [h, {}]) {
        const res = await extLocal.request(path, {
          method,
          headers: { ...headers, "content-type": "application/json" },
          ...(method === "GET" ? {} : { body: "{}" }),
        });
        expect(res.status, `${method} ${path}`).toBe(404);
      }
    }
    // The removed API-key routes are paths no route declares: 404 once signed
    // in, and the sign-in challenge before that.
    for (const [method, path] of [
      ["GET", `/v1/users/${id}/api-keys`],
      ["POST", `/v1/users/${id}/api-keys`],
      ["DELETE", `/v1/users/${id}/api-keys/k`],
      ["POST", "/v1/auth/api-key/create"],
      // And the removed device-session routes.
      ["POST", "/v1/auth/device-sessions"],
      ["POST", "/v1/auth/unlock"],
    ] as const) {
      expect((await extLocal.request(path, { method, headers: h })).status, `${method} ${path}`).toBe(404);
      expect((await extLocal.request(path, { method })).status, `anonymous ${method} ${path}`).toBe(401);
    }
    const doc = (await (await extLocal.request("/openapi.json")).json()) as {
      paths: Record<string, unknown>;
    };
    expect(
      Object.keys(doc.paths).filter((p) => p.startsWith("/v1/auth") || p.startsWith("/v1/users")),
    ).toEqual([]);
    const version = (await (await extLocal.request("/v1/system/version")).json()) as {
      capabilities: string[];
    };
    expect(version.capabilities).not.toContain("auth.device-sessions");
    expect(version.capabilities).toContain("events.stream");
    expect(version.capabilities).toContain("auth.device-credentials");
  });
});

describe("actions and events", () => {
  it("record a token principal by principal id, with its label", async () => {
    const userId = await provision(local.issuer, "gina");
    const serviceId = await provision(local.issuer, "svc-gina", { kind: "service" });
    local.now = Date.now();
    const asUser = bearer(await local.sign({ claims: { sub: "gina" } }));
    const asService = bearer(
      await local.mintClientCredentials({ clientId: "svc-gina", scopes: ["olliefms:events:read"] }),
    );
    for (const [headers, note, key] of [
      [asUser, "n-user", "key-user"],
      [asService, "n-svc", "key-svc"],
    ] as const) {
      const res = await extLocal.request(`/v1/notes/${note}/touch`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json", "idempotency-key": key },
        body: "{}",
      });
      expect(res.status).toBe(200);
    }
    const rows = await t.db.select().from(events).where(eq(events.entityKind, "note")).orderBy(events.id);
    expect(rows.map((e) => [e.entityId, e.actorKind, e.actorId, e.onBehalfOfUserId])).toEqual([
      ["n-user", "user", userId, null],
      ["n-svc", "service", serviceId, null],
    ]);
    const keys = await t.db.select().from(idempotencyKeys);
    expect(keys.find((k) => k.key === "key-user")?.principalId).toBe(`principal:${userId}`);
    expect(keys.find((k) => k.key === "key-svc")?.principalId).toBe(`principal:${serviceId}`);
    // A replay with the same key does not run the action again.
    const again = await extLocal.request("/v1/notes/n-user/touch", {
      method: "POST",
      headers: { ...asUser, "content-type": "application/json", "idempotency-key": "key-user" },
      body: "{}",
    });
    expect(again.status).toBe(200);
    expect(touched.filter((n) => n === "n-user")).toHaveLength(1);
  });
});

describe("an exp no Date can hold", () => {
  it("is a 401 on /v1/me, not a 500", async () => {
    await provision(local.issuer, "judy");
    local.now = Date.now();
    const token = await local.sign({ claims: { sub: "judy", exp: 1e20 } });
    const res = await extLocal.request("/v1/me", { headers: bearer(token) });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(invalid("invalid claims"));
  });
});

describe("an error while resolving", () => {
  const subject = "private-subject";
  const resolveWith = async (options: Parameters<typeof externalApp>[1]) => {
    local.now = Date.now();
    const token = await local.sign({ claims: { sub: subject } });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await externalApp(local.issuer, options).request("/v1/me", { headers: bearer(token) });
      return { status: res.status, logged: log.mock.calls };
    } finally {
      log.mockRestore();
    }
  };

  it("answers 500 and logs a database error's code only, never the sub", async () => {
    // Sees no tables, so the lookup fails with the subject among its parameters.
    const broken = createDb(t.url, { options: "-c search_path=nowhere" });
    try {
      expect(await resolveWith({ db: broken.db })).toEqual({
        status: 500,
        logged: [["credential resolution failed: 42P01"]],
      });
    } finally {
      await endPool(broken.pool);
    }
  });

  it("logs the name of an error without a code, never its message", async () => {
    await provision(local.issuer, subject);
    const driverProfileIdFor = async () => {
      throw new TypeError(`no profile for ${subject}`);
    };
    expect(await resolveWith({ driverProfileIdFor })).toEqual({
      status: 500,
      logged: [["credential resolution failed: TypeError"]],
    });
  });
});

describe("an issuer outage", () => {
  it("answers 503 on protected routes only, and refuses a token for another issuer without fetching", async () => {
    const cold = externalApp(local.issuer);
    local.jwksDown(true);
    try {
      local.now = Date.now();
      local.fetches = { discovery: 0, jwks: 0, userinfo: 0, redirectedUserinfo: 0 };
      const res = await cold.request("/v1/events", {
        headers: bearer(await local.sign({ claims: { sub: "carol" } })),
      });
      expect(res.status).toBe(503);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
      expect(await res.json()).toMatchObject({
        type: "https://olliefms.org/problems/dependency_unavailable",
      });
      expect(
        (
          await cold.request("/v1/system/version", {
            headers: bearer(await local.sign({ claims: { sub: "carol" } })),
          })
        ).status,
      ).toBe(200);
      const before = { ...local.fetches };
      const other = await local.sign({ claims: { iss: "https://elsewhere.example.com" } });
      expect((await cold.request("/v1/events", { headers: bearer(other) })).status).toBe(401);
      expect(local.fetches).toEqual(before);
    } finally {
      local.jwksDown(false);
    }
  });
});

type Read = { text: string; ended: boolean; endedAt: number };

async function readStream(res: Response, budgetMs: number, until?: (text: string) => boolean): Promise<Read> {
  if (!res.body) throw new Error("no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + budgetMs;
  try {
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { text, ended: false, endedAt: 0 };
      let timer: ReturnType<typeof setTimeout> | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), remaining);
        }),
      ]);
      clearTimeout(timer);
      if (chunk === "timeout") return { text, ended: false, endedAt: 0 };
      if (chunk.done) return { text, ended: true, endedAt: Date.now() };
      text += decoder.decode(chunk.value, { stream: true });
      if (until?.(text)) return { text, ended: false, endedAt: 0 };
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

describe("streams on an access token", () => {
  it("end at exp with no leeway, and a reconnect with Last-Event-ID loses nothing", async () => {
    await provision(local.issuer, "hana");
    local.now = Date.now();
    const exp = Math.floor(Date.now() / 1000) + 2;
    const short = await local.sign({ claims: { sub: "hana", exp } });
    const res = await extLocal.request("/v1/events/stream", { headers: bearer(short) });
    expect(res.status).toBe(200);
    const first = await writeEvent(t.db, {
      type: "note.touched",
      entityKind: "note",
      entityId: "s-1",
      actor: { kind: "system" },
    });
    const read = await readStream(res, 4_000);
    expect(read.ended).toBe(true);
    expect(read.endedAt).toBeGreaterThanOrEqual(exp * 1000);
    expect(read.endedAt).toBeLessThan(exp * 1000 + HEARTBEAT_MS + 200);
    expect(read.text).not.toContain("event: error");
    expect(ids(read.text)).toContain(first.id);

    // Written while no stream is open.
    const missed = await writeEvent(t.db, {
      type: "note.touched",
      entityKind: "note",
      entityId: "s-2",
      actor: { kind: "system" },
    });
    local.now = Date.now();
    const fresh = await local.sign({ claims: { sub: "hana" } });
    const again = await extLocal.request("/v1/events/stream", {
      headers: { ...bearer(fresh), "last-event-id": String(first.id) },
    });
    const replay = await readStream(again, 2_000, (text) => ids(text).includes(missed.id));
    expect(ids(replay.text)).toEqual([missed.id]);
  });

  it("refuses a token already past exp", async () => {
    local.now = Date.now();
    const old = await local.sign({ claims: { sub: "hana", exp: Math.floor(Date.now() / 1000) - 120 } });
    expect((await extLocal.request("/v1/events/stream", { headers: bearer(old) })).status).toBe(401);
  });

  it("refuses a token at or past exp inside the leeway, which other requests accept", async () => {
    await provision(local.issuer, "kim");
    local.now = Date.now();
    const now = Math.floor(Date.now() / 1000);
    for (const exp of [now, now - 30]) {
      const headers = bearer(await local.sign({ claims: { sub: "kim", exp } }));
      expect((await extLocal.request("/v1/me", { headers })).status).toBe(200);
      for (const method of ["GET", "HEAD"]) {
        const res = await extLocal.request("/v1/events/stream", { method, headers });
        const status = res.status;
        if (status !== 401) await res.body?.cancel();
        expect(status, method).toBe(401);
        expect(res.headers.get("content-type")).toBe("application/problem+json");
        expect(res.headers.get("www-authenticate")).toBe(invalid("token expired"));
      }
    }
  });

  it("end within one heartbeat of the principal being disabled", async () => {
    const id = await provision(local.issuer, "ivan");
    local.now = Date.now();
    const token = await local.sign({ claims: { sub: "ivan" } });
    const res = await extLocal.request("/v1/events/stream", { headers: bearer(token) });
    expect(res.status).toBe(200);
    const disabledAt = Date.now();
    await setStatus(t.db, id, "disabled");
    const read = await readStream(res, 2_000);
    expect(read.ended).toBe(true);
    expect(read.endedAt - disabledAt).toBeLessThan(HEARTBEAT_MS + 200);
    await setStatus(t.db, id, "active");
  });
});
