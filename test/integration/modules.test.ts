import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { jobHandlers } from "../../src/boot.js";
import { DEFAULT_SCOPE_PREFIX, toWire } from "../../src/core/auth/prefix.js";
import { adminAudit, job, moduleState, user as userTable } from "../../src/db/schema/index.js";
import type { EventRow } from "../../src/events/journal.js";
import { enqueue } from "../../src/jobs/queue.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { defineModule, RetryLater } from "../../src/module-api/index.js";
import { EVENTS_JOB } from "../../src/modules/host.js";
import { loadModules } from "../../src/modules/load.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli, cliEnv } from "../helpers/cli.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const HELLO = fileURLToPath(new URL("../../examples/modules/hello/index.ts", import.meta.url));
const KEY = randomBytes(32).toString("base64");

type H = Record<string, string>;

// A second module, defined in the test: its event handler fails on demand.
const flaky = { failNext: 0, retryNext: 0, seen: [] as string[] };
const flakyModule = defineModule({
  name: "flaky",
  title: "Flaky",
  publisher: "test",
  version: "1.0.0",
  license: "Apache-2.0",
  coreApi: "^0.3.0",
  events: {
    types: ["facility.created"],
    async handle(event) {
      if (flaky.retryNext > 0) {
        flaky.retryNext--;
        throw new RetryLater("busy", 1);
      }
      if (flaky.failNext > 0) {
        flaky.failNext--;
        throw new Error("broken");
      }
      flaky.seen.push(event.entityId);
    },
  },
});

let t: TestApp;
let owner: H;
let dispatcher: H;
let runner: JobRunner;

beforeAll(async () => {
  const modules = await loadModules([HELLO, "flaky-in-test"], async (specifier) =>
    specifier === "flaky-in-test" ? { default: flakyModule } : import(specifier),
  );
  t = await testApp({ MODULES_SECRET_KEY: KEY }, { modules });
  await createUser(t, { username: "md-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "md-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  owner = (await accessTokenFor(t, "md-owner")).headers;
  dispatcher = (await accessTokenFor(t, "md-dispatcher")).headers;
  runner = createJobRunner({
    db: t.db,
    handlers: jobHandlers(t.db, t.config, "test", t.modules ? { modules: t.modules } : {}),
    log: { log() {}, warn() {}, error() {} },
  });
});
afterAll(async () => {
  await t?.stop();
});

const json = { "content-type": "application/json" };
const call = (h: H, method: string, path: string, body?: unknown) =>
  t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : json) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

// Runs every job that is due now, lane by lane, until none is left.
async function drain() {
  for (let i = 0; i < 50; i++) {
    const ran = (await runner.runOnce("delivery")) || (await runner.runOnce("default"));
    if (!ran) return;
  }
  throw new Error("jobs did not settle");
}

// Delivery waits a minute when idle; tests move it to now.
const nudgeDelivery = () =>
  t.db
    .update(job)
    .set({ runAfter: new Date() })
    .where(and(eq(job.kind, EVENTS_JOB), eq(job.status, "queued")));

const counts = async () =>
  (
    await t.pool.query<{ type: string; count: number }>(
      "select type, count from mod_hello.event_count order by type",
    )
  ).rows;
const greetings = async () =>
  (await t.pool.query<{ text: string }>("select text from mod_hello.greeting order by id")).rows.map(
    (r) => r.text,
  );

async function newTerminal(name: string): Promise<string> {
  const res = await call(owner, "POST", "/v1/terminals", { name, timezone: "America/Chicago" });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

describe("module host", () => {
  it("runs a module's migrations in its own schema", async () => {
    const tables = await t.pool.query<{ table_name: string }>(
      "select table_name from information_schema.tables where table_schema = 'mod_hello' order by table_name",
    );
    expect(tables.rows.map((r) => r.table_name)).toEqual(["__migrations", "event_count", "greeting"]);
  });

  it("names every loaded module publicly, as the module exception asks", async () => {
    const res = await t.app.request("/v1/system/version");
    expect(((await res.json()) as { modules: unknown }).modules).toEqual([
      { name: "hello", publisher: "OG Holdings US, Inc.", version: "0.1.0" },
      { name: "flaky", publisher: "test", version: "1.0.0" },
    ]);
  });

  it("lists loaded modules, disabled, to system:admin only", async () => {
    const res = await call(owner, "GET", "/v1/modules");
    expect(res.status).toBe(200);
    const { items } = (await res.json()) as { items: Array<Record<string, unknown>> };
    expect(items.map((m) => m.name)).toEqual(["hello", "flaky"]);
    expect(items[0]).toMatchObject({
      enabled: false,
      version: "0.1.0",
      jobs: ["hello.greet"],
      hasSettings: true,
      events: { types: ["terminal.*"], cursor: null, error: null },
      connection: { status: "not_connected", account: null },
    });
    expect(items[1]).toMatchObject({ connection: null, hasSettings: false, jobs: [] });
    expect((await call(dispatcher, "GET", "/v1/modules")).status).toBe(403);
    expect((await call(owner, "GET", "/v1/modules/nope")).status).toBe(404);
  });

  it("delivers only events written after it is enabled, then runs the jobs they queue", async () => {
    await newTerminal("Before enable");
    const res = await call(owner, "PATCH", "/v1/modules/hello", { enabled: true });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: true });
    const audit = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "module enable"));
    expect(audit.at(-1)).toMatchObject({
      osUser: "(api)",
      result: "ok",
      detail: { module: "hello", changed: true },
    });

    const id = await newTerminal("After enable");
    await drain();
    expect(await counts()).toEqual([{ type: "terminal.created", count: 1 }]);
    expect(await greetings()).toEqual([`Hello, terminal ${id}`]);

    // Again: nothing new, nothing repeated.
    await nudgeDelivery();
    await drain();
    expect(await counts()).toEqual([{ type: "terminal.created", count: 1 }]);
  });

  it("holds a disabled module's jobs without spending their attempts", async () => {
    expect((await call(owner, "PATCH", "/v1/modules/hello", { enabled: false })).status).toBe(200);
    const ctx = t.modules?.contextFor(t.modules.modules[0] as never);
    await ctx?.db.enqueue("greet", { terminalId: "held" });
    await drain();
    const [held] = await t.db.select().from(job).where(eq(job.kind, "hello.greet"));
    expect(held).toMatchObject({ status: "queued", attempts: 0, lastError: "module hello is disabled" });
    expect(held?.runAfter.getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect(await greetings()).not.toContain("Hello, terminal held");
    // Enabled again: the held job runs once it is due.
    expect((await call(owner, "PATCH", "/v1/modules/hello", { enabled: true })).status).toBe(200);
    await t.db.update(job).set({ runAfter: new Date() }).where(eq(job.kind, "hello.greet"));
    await drain();
    expect(await greetings()).toContain("Hello, terminal held");
  });

  it("keeps secret settings write-only and encrypted, and hands them to the module", async () => {
    const before = await call(owner, "GET", "/v1/modules/hello/settings");
    expect(before.status).toBe(200);
    const body = (await before.json()) as Record<string, Record<string, unknown>>;
    expect(body.values).toEqual({
      greeting: "Hello",
      loud: false,
      authorizeUrl: "https://example.com/authorize",
    });
    expect(body.secrets).toEqual({ apiToken: false });
    expect(body.schema).toMatchObject({
      type: "object",
      additionalProperties: false,
      properties: {
        apiToken: { type: "string", writeOnly: true },
        loud: { type: "boolean", default: false },
      },
    });

    const put = await call(owner, "PUT", "/v1/modules/hello/settings", {
      greeting: "Howdy",
      loud: true,
      apiToken: "tok-very-secret",
    });
    expect(put.status, await put.clone().text()).toBe(200);
    const text = await put.text();
    expect(text).not.toContain("tok-very-secret");
    expect(JSON.parse(text)).toMatchObject({
      values: { greeting: "Howdy", loud: true },
      secrets: { apiToken: true },
    });
    const [row] = await t.db.select().from(moduleState).where(eq(moduleState.name, "hello"));
    expect(JSON.stringify(row)).not.toContain("tok-very-secret");
    const audit = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "module settings set"));
    expect(audit.at(-1)?.detail).toMatchObject({ module: "hello", secretsSet: ["apiToken"] });
    expect(JSON.stringify(audit)).not.toContain("tok-very-secret");

    const m = t.modules?.find("hello");
    if (!m || !t.modules) throw new Error("hello not loaded");
    expect(await t.modules.contextFor(m).settings()).toMatchObject({
      greeting: "Howdy",
      apiToken: "tok-very-secret",
    });

    // Left out: kept. Null: cleared. Wrong types and unknown names: refused.
    await call(owner, "PUT", "/v1/modules/hello/settings", { greeting: "Hi" });
    expect(await t.modules.contextFor(m).settings()).toMatchObject({
      greeting: "Hi",
      loud: false,
      apiToken: "tok-very-secret",
    });
    const bad = await call(owner, "PUT", "/v1/modules/hello/settings", { greeting: 5, colour: "red" });
    expect(bad.status).toBe(400);
    expect(
      ((await bad.json()) as { errors: Array<{ path: string }> }).errors.map((e) => e.path).sort(),
    ).toEqual(["colour", "greeting"]);
    await call(owner, "PUT", "/v1/modules/hello/settings", { apiToken: null });
    expect(await t.modules.contextFor(m).settings()).not.toHaveProperty("apiToken");
    expect((await call(dispatcher, "PUT", "/v1/modules/hello/settings", {})).status).toBe(403);
  });

  it("connects through a single-use state and stores the credentials encrypted", async () => {
    const start = await call(owner, "POST", "/v1/modules/hello/connect", {
      returnTo: "http://localhost:3000/settings/modules",
    });
    expect(start.status, await start.clone().text()).toBe(200);
    const { url } = (await start.json()) as { url: string };
    const authorize = new URL(url);
    expect(authorize.origin).toBe("https://example.com");
    const state = authorize.searchParams.get("state") ?? "";
    expect(authorize.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/v1/modules/hello/connect/callback",
    );

    const back = await t.app.request(
      `/v1/modules/hello/connect/callback?state=${state}&code=code-from-provider&account=Acme`,
    );
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(
      "http://localhost:3000/settings/modules?module=hello&connect=connected",
    );
    const again = await t.app.request(
      `/v1/modules/hello/connect/callback?state=${state}&code=code-from-provider`,
    );
    expect(again.status).toBe(400);

    const m = t.modules?.find("hello");
    if (!m || !t.modules) throw new Error("hello not loaded");
    expect(await t.modules.contextFor(m).credentials()).toEqual({ code: "code-from-provider" });
    const [row] = await t.db.select().from(moduleState).where(eq(moduleState.name, "hello"));
    expect(row).toMatchObject({ connectionStatus: "connected", connectionAccount: "Acme" });
    expect(row?.credentials).not.toContain("code-from-provider");
    const audit = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "module connect"));
    expect(audit.at(-1)).toMatchObject({
      result: "ok",
      osUser: "(api)",
      // The program that started it, though its end is a browser's redirect.
      actorClientId: expect.any(String),
      detail: { account: "Acme" },
    });

    const foreign = await call(owner, "POST", "/v1/modules/hello/connect", {
      returnTo: "https://evil.example/x",
    });
    expect(foreign.status).toBe(400);
    expect((await call(owner, "POST", "/v1/modules/flaky/connect", {})).status).toBe(409);

    const drop = await call(owner, "DELETE", "/v1/modules/hello/connect");
    expect(drop.status).toBe(200);
    expect(await drop.json()).toMatchObject({ connection: { status: "not_connected", account: null } });
    expect(await t.modules.contextFor(m).credentials()).toBeNull();
  });

  it("holds a module's later events while one fails, and resumes when enabled again", async () => {
    expect((await call(owner, "PATCH", "/v1/modules/flaky", { enabled: true })).status).toBe(200);
    const facility = async (name: string) => {
      const res = await call(owner, "POST", "/v1/facilities", {
        name,
        address: { line1: "1 Main St", city: "Springfield", state: "IL", postalCode: "62701" },
      });
      expect(res.status, await res.clone().text()).toBe(201);
      return ((await res.json()) as { id: string }).id;
    };
    // A retryable failure waits and tries again; the order holds.
    flaky.retryNext = 1;
    const a = await facility("Flaky A");
    await drain();
    expect(flaky.seen).toEqual([]);
    await nudgeDelivery();
    await drain();
    expect(flaky.seen).toEqual([a]);

    // Any other failure stops delivery and says why.
    flaky.failNext = 1;
    const b = await facility("Flaky B");
    const c = await facility("Flaky C");
    await nudgeDelivery();
    await drain();
    expect(flaky.seen).toEqual([a]);
    const stopped = (await (await call(owner, "GET", "/v1/modules/flaky")).json()) as {
      events: { error: string };
    };
    expect(stopped.events.error).toBe("broken");
    expect(
      (await t.db.select().from(job).where(eq(job.dedupeKey, "module.events:flaky"))).every(
        (j) => j.status === "failed",
      ),
    ).toBe(true);

    // Enabled again: resumed from the event that failed, nothing skipped.
    const resumed = await call(owner, "PATCH", "/v1/modules/flaky", { enabled: true });
    expect(await resumed.json()).toMatchObject({ enabled: true, events: { error: null } });
    await drain();
    expect(flaky.seen).toEqual([a, b, c]);
  });

  it("retries a module's job when its state cannot be read", async () => {
    await call(owner, "PATCH", "/v1/modules/hello", { enabled: true });
    await drain();
    await enqueue(t.db, { kind: "hello.greet", dedupeKey: "unread", maxAttempts: 3 });
    await t.pool.query("alter table module_state rename to module_state_away");
    try {
      await drain();
    } finally {
      await t.pool.query("alter table module_state_away rename to module_state");
    }
    const [waiting] = await t.db.select().from(job).where(eq(job.dedupeKey, "unread"));
    expect(waiting).toMatchObject({ status: "queued", attempts: 1 });
    await t.db.delete(job).where(eq(job.dedupeKey, "unread"));
  });

  it("waits and goes on when the server's own work fails, not the module's", async () => {
    const before = flaky.seen.length;
    const res = await call(owner, "POST", "/v1/facilities", {
      name: "Flaky D",
      address: { line1: "1 Main St", city: "Springfield", state: "IL", postalCode: "62701" },
    });
    expect(res.status).toBe(201);
    const { id } = (await res.json()) as { id: string };
    // The cursor cannot be saved, as when the database drops the connection.
    await t.pool.query(`create function no_cursor() returns trigger language plpgsql as
      $$ begin raise exception 'the database hiccuped'; end $$`);
    await t.pool.query(
      "create trigger no_cursor before update of event_cursor on module_state for each row execute function no_cursor()",
    );
    try {
      await nudgeDelivery();
      await drain();
    } finally {
      await t.pool.query("drop trigger no_cursor on module_state");
      await t.pool.query("drop function no_cursor()");
    }
    const [waiting] = await t.db.select().from(job).where(eq(job.dedupeKey, "module.events:flaky"));
    expect(waiting).toMatchObject({ status: "queued", attempts: 1 });
    const state = await (await call(owner, "GET", "/v1/modules/flaky")).json();
    expect(state).toMatchObject({ events: { error: null } });
    // Delivered again, at least once, and on from there.
    await nudgeDelivery();
    await drain();
    expect(flaky.seen.slice(before)).toEqual([id, id]);
    expect(await t.db.select().from(job).where(eq(job.dedupeKey, "module.events:flaky"))).toMatchObject([
      { status: "queued", attempts: 0 },
    ]);
  });
});

describe("module catalogs", () => {
  let billing: H;
  beforeAll(async () => {
    await createUser(t, { username: "md-billing", password: PASSWORD, roles: ["billing"] });
    billing = (await accessTokenFor(t, "md-billing")).headers;
    expect((await call(owner, "PATCH", "/v1/modules/hello", { enabled: true })).status).toBe(200);
  });

  const wire = toWire("hello.greetings:read", DEFAULT_SCOPE_PREFIX);
  const scopesOf = async (h: H) =>
    ((await (await call(h, "GET", "/v1/me")).json()) as { scopes: string[] }).scopes;

  it("publishes a module's scope, held by the owner and the roles it names", async () => {
    const version = (await (await t.app.request("/v1/system/version")).json()) as {
      scopes: Array<{ name: string; status: string }>;
    };
    expect(version.scopes.at(-1)).toMatchObject({ name: wire, status: "active" });
    expect(version.scopes.filter((s) => s.name.includes("hello."))).toHaveLength(1);
    expect(await scopesOf(owner)).toContain(wire);
    expect(await scopesOf(dispatcher)).toContain(wire);
    expect(await scopesOf(billing)).not.toContain(wire);
    expect(await (await call(owner, "GET", "/v1/modules/hello")).json()).toMatchObject({
      scopes: [{ name: wire, defaultRoles: ["dispatcher"] }],
      eventKinds: ["hello.greeting"],
      notificationTypes: ["hello.greeted"],
    });
  });

  it("writes a module's events and notifications to those holding its scope", async () => {
    const id = await newTerminal("Catalog terminal");
    await drain();
    const greeted = (
      await t.pool.query<{ id: string }>("select id from mod_hello.greeting where terminal_id = $1", [id])
    ).rows[0]?.id;
    expect(greeted).toBeDefined();

    const eventsFor = async (h: H) => {
      const res = await call(h, "GET", "/v1/events?entityKind=hello.greeting");
      expect(res.status).toBe(200);
      return ((await res.json()) as { items: Array<Record<string, unknown>> }).items;
    };
    const seen = await eventsFor(dispatcher);
    expect(seen.find((e) => e.entityId === greeted)).toMatchObject({
      type: "hello.greeting.created",
      actorKind: "system",
      payload: { terminalId: id, text: `Hello, terminal ${id}` },
    });
    expect(await eventsFor(billing)).toEqual([]);

    const notificationsFor = async (h: H) => {
      const res = await call(h, "GET", "/v1/notifications");
      expect(res.status).toBe(200);
      return ((await res.json()) as { items: Array<Record<string, unknown>> }).items.filter(
        (n) => n.type === "hello.greeted",
      );
    };
    const mine = await notificationsFor(dispatcher);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({ entityKind: "hello.greeting", entityId: greeted });
    expect(await notificationsFor(owner)).toHaveLength(1);
    expect(await notificationsFor(billing)).toEqual([]);

    // The greeting's job again: no second event or notification.
    await t.db.update(job).set({ status: "queued", runAfter: new Date() }).where(eq(job.kind, "hello.greet"));
    await drain();
    expect(await notificationsFor(dispatcher)).toHaveLength(1);
  });

  it("offers a module's notification types in the settings of those who get them", async () => {
    const typesOf = async (h: H) =>
      (
        (await (await call(h, "GET", "/v1/me/notification-settings")).json()) as {
          items: Array<{ type: string }>;
        }
      ).items.map((s) => s.type);
    expect(await typesOf(dispatcher)).toContain("hello.greeted");
    expect(await typesOf(billing)).not.toContain("hello.greeted");
  });

  it("never lets a module table stand in for a core one", async () => {
    await t.pool.query(
      "create table mod_hello.events (id int); create table mod_hello.job (id int); create table mod_hello.notification (id int)",
    );
    try {
      const id = await newTerminal("Shadowed terminal");
      await nudgeDelivery();
      await drain();
      const core = await t.pool.query(
        "select 1 from public.events where type = 'hello.greeting.created' and payload->>'terminalId' = $1",
        [id],
      );
      expect(core.rowCount).toBe(1);
      for (const table of ["events", "job", "notification"]) {
        const shadow = await t.pool.query(`select count(*)::int as n from mod_hello.${table}`);
        expect(shadow.rows[0]).toEqual({ n: 0 });
      }
    } finally {
      await t.pool.query("drop table mod_hello.events, mod_hello.job, mod_hello.notification");
    }
  });

  it("refuses an event or notification the module does not declare", async () => {
    const ctx = t.modules?.contextFor(t.modules.modules[0] as never);
    await expect(
      ctx?.db.writeEvent({ type: "hello.thing.created", entityKind: "terminal", entityId: "x" }),
    ).rejects.toThrow("declares no event kind terminal");
    await expect(
      ctx?.db.writeEvent({ type: "terminal.created", entityKind: "hello.greeting", entityId: "x" }),
    ).rejects.toThrow("must be hello.<...>");
    await expect(
      ctx?.db.notify({
        type: "trip.dispatched",
        entity: { kind: "x", id: "x" },
        data: {},
        key: "k",
        to: "holders",
      }),
    ).rejects.toThrow("declares no notification type trip.dispatched");
  });
});

describe("module host, guards", () => {
  it("wakes an idle delivery when a wanted event is written, never one waiting to retry", async () => {
    const m = t.modules;
    if (!m) throw new Error("modules not loaded");
    let emit: (e: EventRow) => void = () => {};
    const unwatch = m.watch({
      subscribe(fn) {
        emit = fn;
        return () => {};
      },
    });
    const key = "module.events:hello";
    const later = new Date(Date.now() + 60 * 60_000);
    const settle = () => new Promise((r) => setTimeout(r, 300));
    const delivery = async () =>
      (
        await t.db
          .select()
          .from(job)
          .where(and(eq(job.dedupeKey, key), eq(job.status, "queued")))
      )[0];
    try {
      // Waiting to retry after a failure: the event leaves its backoff alone.
      await m.queueDelivery(t.db, "hello", later);
      await t.db
        .update(job)
        .set({ attempts: 3 })
        .where(and(eq(job.dedupeKey, key), eq(job.status, "queued")));
      emit({ type: "terminal.created" } as EventRow);
      await settle();
      expect((await delivery())?.runAfter.getTime()).toBe(later.getTime());

      // Idle (no attempt spent): moved to now.
      await m.queueDelivery(t.db, "hello", later);
      emit({ type: "terminal.created" } as EventRow);
      await vi.waitFor(
        async () => expect((await delivery())?.runAfter.getTime()).toBeLessThanOrEqual(Date.now()),
        { timeout: 10_000 },
      );
    } finally {
      unwatch();
      await t.db.delete(job).where(and(eq(job.dedupeKey, key), eq(job.status, "queued")));
    }
  });

  it("refuses a connect callback once its starter no longer holds system:admin", async () => {
    await createUser(t, { username: "md-owner2", password: PASSWORD, roles: ["owner"] });
    const second = (await accessTokenFor(t, "md-owner2")).headers;
    const start = await call(second, "POST", "/v1/modules/hello/connect", {
      returnTo: "http://localhost:3000/settings/modules",
    });
    expect(start.status, await start.clone().text()).toBe(200);
    const state = new URL(((await start.json()) as { url: string }).url).searchParams.get("state") ?? "";

    await t.db.update(userTable).set({ status: "disabled" }).where(eq(userTable.username, "md-owner2"));
    const back = await t.app.request(`/v1/modules/hello/connect/callback?state=${state}&code=late`);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe(
      "http://localhost:3000/settings/modules?module=hello&connect=error",
    );
    const [row] = await t.db.select().from(moduleState).where(eq(moduleState.name, "hello"));
    expect(row).toMatchObject({ connectionStatus: "not_connected", credentials: null });
    const audit = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "module connect"));
    expect(audit.at(-1)).toMatchObject({ result: "refused", detail: { refusal: "principal_disabled" } });
  });
});

describe("module CLI", () => {
  const env = () => cliEnv(t.url, { OLLIE_MODULES: HELLO, MODULES_SECRET_KEY: KEY });

  it("lists, enables and disables, audited", async () => {
    const list = await cli(t, ["module", "list", "--json"], { env: env() });
    expect(list.code, list.stderr).toBe(0);
    expect(JSON.parse(list.stdout).modules.map((m: { name: string }) => m.name)).toEqual(["hello"]);
    const off = await cli(t, ["module", "disable", "hello"], { env: env() });
    expect(off.code, off.stderr).toBe(0);
    expect(off.stdout).toContain("module hello is off");
    const rows = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "module disable"));
    expect(rows.at(-1)).toMatchObject({
      result: "ok",
      actorPrincipalId: null,
      detail: { module: "hello", changed: true },
    });
    const missing = await cli(t, ["module", "enable", "nope"], { env: env() });
    expect(missing.code).toBe(3);
  });

  it("runs a module's own command", async () => {
    const res = await cli(t, ["hello", "counts", "--json"], { env: env() });
    expect(res.code, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout).counts).toEqual(await counts());
    const rows = await t.db.select().from(adminAudit).where(eq(adminAudit.command, "module command"));
    expect(rows.at(-1)?.detail).toEqual({ module: "hello", command: "counts" });
  });

  it("fails when a listed module does not load", async () => {
    const res = await cli(t, ["module", "list"], {
      env: cliEnv(t.url, { OLLIE_MODULES: "/nowhere/at/all" }),
    });
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Module /nowhere/at/all: no such file or directory");
  });

  it("needs MODULES_SECRET_KEY for a module with secrets", async () => {
    const res = await cli(t, ["module", "list"], { env: cliEnv(t.url, { OLLIE_MODULES: HELLO }) });
    expect(res.code).toBe(1);
    expect(res.stderr + res.stdout).toContain("MODULES_SECRET_KEY must be set");
  });
});
