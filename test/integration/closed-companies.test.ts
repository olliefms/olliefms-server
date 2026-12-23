import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { adminAudit, job, notification, position, principal, truck } from "../../src/db/schema/index.js";
import { pruneAccessLog } from "../../src/documents/prune.js";
import { pruneMessages } from "../../src/email/store.js";
import { createEventBus } from "../../src/events/bus.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { createServiceAccount } from "../../src/idp/serviceAccounts.js";
import { enqueue } from "../../src/jobs/queue.js";
import { createJobRunner, type JobHandler } from "../../src/jobs/runner.js";
import { pruneNotifications } from "../../src/notifications/jobs.js";
import { prunePositions } from "../../src/positions/store.js";
import { OPEN_WHEN_CLOSED } from "../../src/tenancy/closed.js";
import {
  asSystem,
  currentTenantId,
  DEFAULT_TENANT_ID,
  runInTenant,
  setFallbackTenant,
} from "../../src/tenancy/context.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { findTenantBySlug, forEachTenant } from "../../src/tenancy/store.js";
import { tenantConfig } from "../../src/tenancy/urls.js";
import { unzipped } from "../helpers/archive.js";
import { cli } from "../helpers/cli.js";
import { startTestDb, type TestDb } from "../helpers/db.js";
import { pkce } from "../helpers/oauth.js";

// A closed company (docs/design/closed-companies.md): its people sign in and
// export its records, and nothing else works until it is opened again.

const PASSWORD = "correct horse battery";
const HOME = "http://localhost:3000";
const APP = "https://{tenant}.app.fleet.test";
const EVERY_SCOPE = "openid profile offline_access";

type H = Record<string, string>;
type Json = Record<string, unknown>;

let t: TestDb;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let app: ReturnType<typeof buildApp>;
let config: ReturnType<typeof loadConfig>;
let operator: H;
let dir: string;
let acme: string;
let owner: H;

const tenancy: Tenancy = {
  multiTenant: true,
  resolve: async ({ host }) => {
    if (host === "localhost") return { tenant: DEFAULT_TENANT_ID };
    const row = await findTenantBySlug(t.db, host.split(".")[0] ?? "");
    return row ? { tenant: row.id } : { notFound: true };
  },
};

async function call(method: string, url: string, headers: H, body?: unknown) {
  const res = await app.request(url.startsWith("/") ? `${HOME}${url}` : url, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("json");
  return { status: res.status, headers: res.headers, text, body: (json ? JSON.parse(text) : {}) as Json };
}
const slugOf = (r: { body: Json }) => String(r.body.type).split("/").pop();
const at = (slug: string, path: string) => `https://${slug}.fleet.test${path}`;
// What this server knew of the tenants is out of date from here on.
const later = (ms = 11_000) => vi.setSystemTime(Date.now() + ms);

async function serviceToken(tenant: string, base: string, scopes: Scope[], operator = false) {
  const made = await runInTenant(tenant, () =>
    t.db.transaction((tx) =>
      createServiceAccount(tx, tenantConfig(config), {
        name: `Agent ${scopes.join(" ")}`,
        scopes,
        allowPrivileged: true,
        operator,
        authMethod: "client_secret_basic",
        description: null,
      }),
    ),
  );
  const res = await app.request(`${base}/idp/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${made.clientId}:${made.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "client_credentials", resource: base }).toString(),
  });
  expect(res.status).toBe(200);
  return { authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}` };
}

// A browser at one company's address.
function browser(slug: string) {
  const jar = new Map<string, string>();
  const base = `https://${slug}.fleet.test`;
  const go = async (path: string, form?: Record<string, string>) => {
    const res = await app.request(new URL(path, base).toString(), {
      method: form ? "POST" : "GET",
      headers: {
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
        accept: "text/html",
        ...(form ? { origin: base, "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      jar.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    return res;
  };
  const field = (page: string, name: string) =>
    (new RegExp(`name="${name}" value="([^"]*)"`).exec(page)?.[1] ?? "").replaceAll("&amp;", "&");
  return { go, field, base };
}

async function newCompany(slug: string) {
  const made = await call("POST", "/v1/instance/tenants", operator, {
    slug,
    name: `Fleet ${slug}`,
    baseUrl: `https://${slug}.fleet.test`,
  });
  expect(made.status, made.text).toBe(201);
  const invited = await call("POST", `/v1/instance/tenants/${slug}/owner-invitation`, operator, {
    username: "olive",
  });
  const { pathname, hash } = new URL(String(invited.body.url));
  const b = browser(slug);
  const csrf = b.field(await (await b.go(pathname)).text(), "csrf");
  const set = await b.go(pathname, { csrf, token: hash.slice(1), password: PASSWORD, confirm: PASSWORD });
  expect(set.status).toBe(303);
  return String(made.body.id);
}

// The whole sign-in an app does, by password.
async function signIn(slug: string, username = "olive") {
  const b = browser(slug);
  const { verifier, challenge } = pkce();
  const redirect = `https://${slug}.app.fleet.test/callback`;
  const discovery = (await (await b.go("/idp/.well-known/openid-configuration")).json()) as {
    scopes_supported: string[];
  };
  const scope = [
    ...EVERY_SCOPE.split(" "),
    ...discovery.scopes_supported.filter((s) =>
      /^olliefms:(me:read|system:admin|company:export|users:read|users:write|assets:read|blobs:read|blobs:write)$/.test(
        s,
      ),
    ),
  ].join(" ");
  const authorize = await b.go(
    `/idp/oauth2/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: "fleet-app",
      redirect_uri: redirect,
      scope,
      state: "st",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: b.base,
    })}`,
  );
  const page = await (await b.go(authorize.headers.get("location") ?? "")).text();
  const signed = await b.go("/idp/sign-in", {
    oauth_query: b.field(page, "oauth_query"),
    csrf: b.field(page, "csrf"),
    method: "password",
    username,
    password: PASSWORD,
  });
  const code = new URL(signed.headers.get("location") ?? "", b.base).searchParams.get("code");
  expect(code, `${signed.status}`).toBeTruthy();
  const res = await b.go("/idp/oauth2/token", {
    grant_type: "authorization_code",
    code: String(code),
    code_verifier: verifier,
    redirect_uri: redirect,
    client_id: "fleet-app",
    resource: b.base,
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return { authorization: `Bearer ${((await res.json()) as { access_token: string }).access_token}` };
}

const close = async (slug: string, body: Json = { reason: "canceled" }) => {
  const res = await call("PUT", `/v1/instance/tenants/${slug}/closure`, operator, body);
  later();
  return res;
};
const open = async (slug: string) => {
  const res = await call("DELETE", `/v1/instance/tenants/${slug}/closure`, operator);
  later();
  return res;
};

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  dir = mkdtempSync(join(tmpdir(), "olliefms-closed-"));
  const file = join(dir, "clients.json");
  writeFileSync(
    file,
    JSON.stringify({
      clients: [
        {
          clientId: "fleet-app",
          name: "Fleet app",
          authMethod: "none",
          redirectUris: [`${APP}/callback`],
          postLogoutRedirectUris: [`${APP}/`],
          firstParty: true,
        },
      ],
    }),
  );
  t = await startTestDb();
  setFallbackTenant(undefined);
  config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: HOME,
    RP_ID: "localhost",
    RATE_LIMIT: "off",
    CORS_ORIGINS: APP,
    IDP_TENANT_CLIENTS_FILE: file,
    ACCOUNT_URL: "https://billing.fleet.test/?company={tenant}",
    DOCUMENT_STORE_PATH: join(dir, "store"),
  });
  bus = await createEventBus(t.db, t.pool);
  const builtin = createBuiltinAccounts({ db: t.db, config });
  app = buildApp({
    db: t.db,
    builtin,
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
    notificationBus: bus.notifications,
    tenancy,
    sseHeartbeatMs: 50,
  });
  await runInTenant(DEFAULT_TENANT_ID, () => builtin.prepare());
  operator = await serviceToken(DEFAULT_TENANT_ID, HOME, [SCOPE.instanceRead, SCOPE.instanceWrite], true);
  acme = await newCompany("acme");
  await newCompany("other");
  owner = await signIn("acme");
});
afterAll(async () => {
  vi.useRealTimers();
  setFallbackTenant(DEFAULT_TENANT_ID);
  await bus?.stop();
  await t?.stop();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  await open("acme");
});

describe("closing a company", () => {
  it("shows what and until when, repeats, and opens again", async () => {
    const until = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const closed = await close("acme", { reason: "canceled", recordsKeptUntil: until });
    expect(closed.body).toMatchObject({
      slug: "acme",
      status: "closed",
      closing: { reason: "canceled", recordsKeptUntil: until },
    });
    const { from } = closed.body.closing as { from: string };
    // With no time given it stays closed since when it was; the rest is replaced.
    const again = await close("acme", { reason: "unpaid" });
    expect(again.body.closing).toEqual({ from, reason: "unpaid", recordsKeptUntil: null });
    expect((await call("GET", "/v1/instance/tenants/acme", operator)).body).toEqual(again.body);
    for (let i = 0; i < 2; i++)
      expect((await open("acme")).body).toMatchObject({ status: "active", closing: null });
    const rows = await runInTenant(DEFAULT_TENANT_ID, () =>
      t.db
        .select()
        .from(adminAudit)
        .where(and(eq(adminAudit.command, "tenant close"), eq(adminAudit.target, "acme"))),
    );
    expect(rows.at(-1)?.detail).toMatchObject({ reason: "unpaid", previousReason: "canceled" });
  });

  it("is refused for the default tenant, one that is not there, and what makes no sense", async () => {
    expect(slugOf(await close("default"))).toBe("default-tenant");
    expect((await close("nobody")).status).toBe(404);
    expect((await open("nobody")).status).toBe(404);
    expect((await close("acme", { reason: "bored" })).status).toBe(400);
    expect((await close("acme", {})).status).toBe(400);
    const past = new Date(Date.now() - 86_400_000).toISOString();
    expect(slugOf(await close("acme", { reason: "canceled", recordsKeptUntil: past }))).toBe(
      "kept-until-too-early",
    );
    expect((await call("GET", "/v1/instance/tenants/acme", operator)).body.status).toBe("active");
    const reader = await serviceToken(DEFAULT_TENANT_ID, HOME, [SCOPE.instanceRead], true);
    expect(
      (await call("PUT", "/v1/instance/tenants/acme/closure", reader, { reason: "paused" })).status,
    ).toBe(403);
    expect(
      (await call("PUT", at("acme", "/v1/instance/tenants/acme/closure"), owner, { reason: "paused" }))
        .status,
    ).toBe(403);
  });

  it("can be set for the end of the paid time, and called off", async () => {
    const from = new Date(Date.now() + 3_600_000).toISOString();
    expect((await close("acme", { reason: "canceled", from })).body).toMatchObject({
      status: "active",
      closing: { from, reason: "canceled" },
    });
    expect((await call("GET", at("acme", "/v1/trucks"), owner)).status).toBe(200);
    expect((await call("GET", at("acme", "/v1/me"), owner)).body.company).toMatchObject({
      status: "active",
      closing: { from },
    });
    expect((await open("acme")).body.closing).toBeNull();
    const soon = new Date(Date.now() + 5_000).toISOString();
    await close("acme", { reason: "canceled", from: soon });
    expect(slugOf(await call("GET", at("acme", "/v1/trucks"), owner))).toBe("company-closed");
  });

  it("works from the host's command line", async () => {
    const closed = await cli(t, ["tenant", "close", "acme", "--reason", "paused", "--json"]);
    expect(closed.code, closed.stderr).toBe(0);
    expect(closed.json()).toMatchObject({ slug: "acme", closing: { reason: "paused" } });
    expect((await cli(t, ["tenant", "close", "acme"])).code).toBe(2);
    expect((await cli(t, ["tenant", "close", "acme", "--reason", "paused", "--from", "soon"])).code).toBe(2);
    const opened = await cli(t, ["tenant", "reopen", "acme", "--json"]);
    expect(opened.json()).toMatchObject({ status: "active", closing: null });
  });
});

describe("in a closed company", () => {
  it("the owner signs in, is told, exports, and can do nothing else", async () => {
    await close("acme", { reason: "canceled" });
    const h = await signIn("acme");
    const me = await call("GET", at("acme", "/v1/me"), h);
    expect(me.body.company).toMatchObject({
      status: "closed",
      closing: { reason: "canceled" },
      accountUrl: "https://billing.fleet.test/?company=acme",
    });
    expect((await call("GET", at("acme", "/v1/export"), h)).status).toBe(200);
    const res = await app.request(at("acme", "/v1/export/records"), { headers: h });
    expect(res.status).toBe(200);
    const zip = Buffer.from(await res.arrayBuffer());
    expect(zip.subarray(0, 2).toString()).toBe("PK");

    const refused = await call("GET", at("acme", "/v1/trucks"), {
      ...h,
      origin: "https://acme.app.fleet.test",
    });
    expect(refused.status).toBe(403);
    expect(slugOf(refused)).toBe("company-closed");
    // So that the app at its own address can read why.
    expect(refused.headers.get("access-control-allow-origin")).toBe("https://acme.app.fleet.test");
    // Another company is not touched, nor is the server's own.
    expect((await call("GET", at("other", "/v1/trucks"), await signIn("other"))).status).toBe(200);
    expect((await call("GET", "/v1/instance/tenants", operator)).status).toBe(200);

    await open("acme");
    expect((await call("GET", at("acme", "/v1/trucks"), h)).status).toBe(200);
  });

  it("every route is closed but those on the list", async () => {
    const doc = (await call("GET", "/openapi.json", {})).body as { paths: Record<string, Json> };
    const all = Object.entries(doc.paths).flatMap(([path, ops]) =>
      Object.keys(ops)
        .filter((m) => ["get", "post", "put", "patch", "delete"].includes(m))
        .map((m) => [m.toUpperCase(), path] as const),
    );
    for (const [method, path] of OPEN_WHEN_CLOSED) expect(all).toContainEqual([method, path]);
    await close("acme");
    const id = "00000000-0000-7000-8000-000000000001";
    for (const [method, path] of all) {
      if (!path.startsWith("/v1/")) continue;
      const open = OPEN_WHEN_CLOSED.some(([m, p]) => m === method && p === path);
      // With no credential: an open route says who are you, a closed one that it is closed.
      const res = await call(method, at("acme", path.replaceAll(/\{[^}]+\}/g, id)), {});
      if (open) expect(slugOf(res), `${method} ${path}`).not.toBe("company-closed");
      else if (path.startsWith("/v1/tracking/")) expect(res.status, `${method} ${path}`).toBe(410);
      else expect(slugOf(res), `${method} ${path}`).toBe("company-closed");
    }
    expect((await call("GET", at("acme", "/v1/nothing-here"), {})).status).toBe(403);
    const page = await call("GET", at("acme", "/track/abc"), {});
    expect(page.status).toBe(410);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.text).not.toContain("closed");
  });

  it("a person without the export sees only that it is closed", async () => {
    const h = await serviceToken(acme, "https://acme.fleet.test", [SCOPE.meRead, SCOPE.assetsRead]);
    await close("acme", { reason: "unpaid" });
    expect((await call("GET", at("acme", "/v1/me"), h)).body.company).toEqual({
      status: "closed",
      closing: null,
      accountUrl: null,
    });
    expect((await call("GET", at("acme", "/v1/export"), h)).status).toBe(403);
    expect(slugOf(await call("GET", at("acme", "/v1/trucks"), h))).toBe("company-closed");
  });

  it("the owner can still cut someone off, and add nobody", async () => {
    await close("acme");
    const h = await signIn("acme");
    expect((await call("GET", at("acme", "/v1/idp/users"), h)).status).toBe(200);
    expect(slugOf(await call("POST", at("acme", "/v1/idp/users"), h, { username: "eve" }))).toBe(
      "company-closed",
    );
    expect(
      slugOf(await call("POST", "/v1/instance/tenants/acme/owner-invitation", operator, { username: "eve" })),
    ).toBe("tenant-closed");
  });

  it("a suspension still locks everyone out, and lifting it leaves the company closed", async () => {
    await close("acme");
    const h = await signIn("acme");
    const off = await call("PUT", "/v1/instance/tenants/acme/suspension", operator);
    expect(off.body).toMatchObject({ status: "suspended", closing: { reason: "canceled" } });
    later();
    for (const path of [
      "/v1/me",
      "/v1/export",
      "/v1/export/records",
      "/idp/.well-known/openid-configuration",
    ])
      expect(slugOf(await call("GET", at("acme", path), h)), path).toBe("tenant-suspended");
    const on = await call("DELETE", "/v1/instance/tenants/acme/suspension", operator);
    expect(on.body.status).toBe("closed");
    later();
    expect((await call("GET", at("acme", "/v1/export"), h)).status).toBe(200);
  });

  it("an open event stream ends", async () => {
    const h = await serviceToken(acme, "https://acme.fleet.test", [SCOPE.eventsRead]);
    const res = await app.request(at("acme", "/v1/events/stream"), { headers: h });
    expect(res.status).toBe(200);
    await close("acme");
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    while (!(await reader.read()).done) {}
  }, 10_000);
});

describe("behind a closed company", () => {
  // The database's clock is not moved, so these close from a day it knows is past.
  const LONG_AGO = { reason: "canceled", from: "2026-01-01T00:00:00Z" };
  const newTruck = async (unitNumber: string) => {
    const [by] = await t.db.select({ id: principal.id }).from(principal).limit(1);
    const createdBy = String(by?.id);
    const [row] = await t.db.insert(truck).values({ unitNumber, createdBy }).returning({ id: truck.id });
    return { truckId: String(row?.id), createdBy };
  };
  const runnerOf = (ran: string[]) => {
    const handler = (kind: string, held: boolean): JobHandler => ({
      kind,
      lane: "default",
      maxAttempts: 1,
      backoff: { baseMs: 1, capMs: 1 },
      ...(held ? { heldWhenClosed: true as const } : {}),
      run: async () => {
        ran.push(`${kind} ${currentTenantId() === acme}`);
      },
    });
    return createJobRunner({
      db: t.db,
      handlers: [handler("test.sent", false), handler("test.module", true)],
    });
  };

  it("what was queued is finished, a module's work waits, and nothing new starts", async () => {
    await runInTenant(acme, async () => {
      await enqueue(t.db, { kind: "test.sent", maxAttempts: 1, runAfter: new Date(0) });
      await enqueue(t.db, { kind: "test.module", maxAttempts: 1, runAfter: new Date(0) });
    });
    await close("acme", LONG_AGO);
    const ran: string[] = [];
    const runner = runnerOf(ran);
    while (await runner.runOnce()) {}
    expect(ran).toEqual(["test.sent true"]);
    const visited: string[] = [];
    await forEachTenant(t.db, async () => {
      visited.push(String(currentTenantId()));
    });
    expect(visited).not.toContain(acme);
    expect(visited).toContain(DEFAULT_TENANT_ID);
    await open("acme");
    while (await runner.runOnce()) {}
    expect(ran).toEqual(["test.sent true", "test.module true"]);
    expect(await runInTenant(acme, () => t.db.select().from(job).where(eq(job.status, "queued")))).toEqual(
      [],
    );
  });

  it("old positions are kept, and pruned again once it is open", async () => {
    const other = (await findTenantBySlug(t.db, "other"))?.id as string;
    const old = new Date("2020-01-01T00:00:00Z");
    for (const tenant of [acme, other])
      await runInTenant(tenant, async () => {
        const { truckId, createdBy } = await newTruck("OLD-1");
        await t.db
          .insert(position)
          .values({ truckId, recordedAt: old, lat: 35, lng: -90, source: "device", reportedBy: createdBy });
      });
    const left = (tenant: string) =>
      runInTenant(tenant, async () => (await t.db.select().from(position)).length);
    await close("acme", LONG_AGO);
    await asSystem(() => prunePositions(t.db, new Date("2026-01-01"), 100));
    expect([await left(acme), await left(other)]).toEqual([1, 0]);
    await open("acme");
    await asSystem(() => prunePositions(t.db, new Date("2026-01-01"), 100));
    expect(await left(acme)).toBe(0);
  });

  it("nor are its notifications, emails and access log pruned", async () => {
    const other = (await findTenantBySlug(t.db, "other"))?.id as string;
    const old = new Date("2020-01-01T00:00:00Z");
    for (const tenant of [acme, other])
      await runInTenant(tenant, async () => {
        const { createdBy } = await newTruck("OLD-2");
        await t.db
          .insert(notification)
          .values({ recipientPrincipalId: createdBy, type: "x", createdAt: old });
        await t.db.execute(sql`
          insert into document (id, type, uploaded_by) values (gen_random_uuid(), 'other', ${createdBy})`);
        await t.db.execute(sql`
          insert into document_access (id, document_id, page, principal_id, via, accessed_at)
          select gen_random_uuid(), id, 1, ${createdBy}, 'bearer', ${old.toISOString()} from document`);
        await t.db.execute(sql`
          insert into email_message (id, to_address, purpose, subject, message_id_header, status, created_at)
          values (gen_random_uuid(), 'a@b.test', 'test', 's', gen_random_uuid()::text, 'sent', ${old.toISOString()})`);
      });
    await close("acme", LONG_AGO);
    await asSystem(async () => {
      await pruneNotifications(t.db, config.notifications);
      await pruneAccessLog(t.db, new Date("2026-01-01"), 100);
      await pruneMessages(t.db, new Date("2026-01-01"));
    });
    const left = (tenant: string) =>
      runInTenant(tenant, async () => {
        const { rows } = await t.db.execute<{ n: number }>(sql`
          select (select count(*) from notification where type = 'x')::int + (select count(*) from document_access)::int
            + (select count(*) from email_message)::int as n`);
        return rows[0]?.n;
      });
    expect([await left(acme), await left(other)]).toEqual([3, 0]);
  });

  it("its documents still download, from its own part of the store", async () => {
    const h = await signIn("acme");
    const form = new FormData();
    form.set("metadata", JSON.stringify({ type: "other", title: "Kept" }));
    form.append("page", new Blob([new TextEncoder().encode("%PDF-1.7\n%acme only\n")]), "a.pdf");
    const made = await app.request(at("acme", "/v1/documents"), { method: "POST", headers: h, body: form });
    expect(made.status, await made.clone().text()).toBe(201);
    await close("acme", LONG_AGO);
    const plan = (await call("GET", at("acme", "/v1/export"), h)).body as { files: { url: string }[] };
    const res = await app.request(at("acme", String(plan.files[0]?.url)), { headers: h });
    expect(await unzipped(res)).toContain("%acme only");
  });

  it("a download ends when its company is suspended", async () => {
    // The check is made every 30 seconds; the clock is moved past it.
    const h = await signIn("acme");
    await runInTenant(acme, () =>
      t.db.execute(sql`
        insert into email_suppression (id, address, reason) select gen_random_uuid(), 'a' || i || '@b.test', 'rejected'
        from generate_series(1, 200000) i`),
    );
    const res = await app.request(at("acme", "/v1/export/records"), { headers: h });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await call("PUT", "/v1/instance/tenants/acme/suspension", operator);
    later(31_000);
    const rest = (async () => {
      while (!(await reader.read()).done) {}
    })();
    await expect(rest).rejects.toThrow(/no longer allowed/);
    await call("DELETE", "/v1/instance/tenants/acme/suspension", operator);
    later();
  });

  it("one company's export holds nothing of another's", async () => {
    const other = (await findTenantBySlug(t.db, "other"))?.id as string;
    for (const [tenant, unitNumber] of [
      [acme, "ACME-1"],
      [other, "OTHER-1"],
    ] as const)
      await runInTenant(tenant, () => newTruck(unitNumber));
    const res = await app.request(at("acme", "/v1/export/records"), { headers: await signIn("acme") });
    const text = await unzipped(res);
    expect(text).toContain("ACME-1");
    expect(text).not.toContain("OTHER-1");
    expect(text).not.toContain(other);
  });
});
