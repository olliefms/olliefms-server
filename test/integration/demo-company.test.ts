import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import {
  adminAudit,
  demoCode,
  demoTruck,
  device,
  driverHours,
  facilityTip,
  job,
  tenant,
  trip,
} from "../../src/db/schema/index.js";
import { DEMO_TRUCKS } from "../../src/demo/data.js";
import { DEMO_REFRESH_JOB, DEMO_RESET_JOB, refreshDemo, resetDemoTruck } from "../../src/demo/jobs.js";
import { createEventBus } from "../../src/events/bus.js";
import { createBuiltinAccounts } from "../../src/idp/index.js";
import { DEFAULT_TENANT_ID, runInTenant, setFallbackTenant } from "../../src/tenancy/context.js";
import type { Tenancy } from "../../src/tenancy/provider.js";
import { findTenantBySlug } from "../../src/tenancy/store.js";
import { findTrip } from "../../src/trips/store.js";
import { cli } from "../helpers/cli.js";
import { startTestDb, type TestDb } from "../helpers/db.js";

// A demo company and its code (docs/operations/demo-company.md): only for a
// company made as a demo, good many times, revocable, five tablets at a time,
// each on a truck whose trip is under way.

type Json = Record<string, unknown>;
const HOUR = 3_600_000;
let t: TestDb;
let bus: Awaited<ReturnType<typeof createEventBus>>;
let app: ReturnType<typeof buildApp>;
let demoId: string;
let realId: string;

const tenancy: Tenancy = {
  multiTenant: true,
  resolve: async ({ host }) => {
    if (host === "localhost") return { tenant: DEFAULT_TENANT_ID };
    const row = await findTenantBySlug(t.db, host.split(".")[0] ?? "");
    return row ? { tenant: row.id } : { notFound: true };
  },
};

beforeAll(async () => {
  t = await startTestDb();
  bus = await createEventBus(t.db, t.pool);
  const config = loadConfig({
    DATABASE_URL: t.url,
    AUTH_SECRET: "t".repeat(40),
    PUBLIC_BASE_URL: "http://localhost:3000",
    RP_ID: "localhost",
    RATE_LIMIT: "off",
  });
  app = buildApp({
    db: t.db,
    builtin: createBuiltinAccounts({ db: t.db, config }),
    config,
    version: "test",
    driverProfileIdFor: async () => null,
    eventBus: bus,
    notificationBus: bus.notifications,
    tenancy,
  });
  const ok = async (argv: string[]) => {
    const r = await cli(t, [...argv, "--json"]);
    expect(r.stderr).toBe("");
    return JSON.parse(r.stdout) as Json;
  };
  demoId = String(
    (
      await ok([
        "tenant",
        "create",
        "demo",
        "--name",
        "Demo Trucking",
        "--base-url",
        "https://demo.fleet.test",
        "--demo",
      ])
    ).id,
  );
  realId = String(
    (
      await ok([
        "tenant",
        "create",
        "real",
        "--name",
        "Real Trucking",
        "--base-url",
        "https://real.fleet.test",
      ])
    ).id,
  );
  setFallbackTenant(DEFAULT_TENANT_ID);
}, 120_000);
afterAll(async () => {
  await bus?.stop();
  await t?.stop();
});

const inDemo = <T>(fn: () => T) => runInTenant(demoId, fn);
async function command(argv: string[]) {
  const r = await cli(t, [...argv, "--json"]);
  setFallbackTenant(DEFAULT_TENANT_ID);
  return { ...r, body: JSON.parse(r.stdout || r.stderr) as Json };
}
const makeCode = async (...more: string[]) => {
  const r = await command(["--tenant", "demo", "demo", "code", "create", ...more]);
  expect(r.code).toBe(0);
  return r.body as { code: string; link: string; server: string; expiresAt: string };
};
async function call(method: string, path: string, body?: unknown, token?: string, host = "demo") {
  const res = await app.request(`https://${host}.fleet.test${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json };
}
type Paired = { device: { id: string }; truck: { id: string; unitNumber: string }; secret: string };
const pair = async (code: string, host = "demo") => {
  const r = await call("POST", "/v1/devices/pair", { code }, undefined, host);
  return { status: r.status, ...(r.body as unknown as Paired) };
};
const unlock = async (p: Paired) => {
  const r = await call("POST", `/v1/devices/${p.device.id}/unlock`, { secret: p.secret });
  return { status: r.status, token: String(r.body.token) };
};
const tripOf = (truckId: string) =>
  inDemo(async () => {
    const [row] = await t.db.select().from(demoTruck).where(eq(demoTruck.truckId, truckId));
    const found = row?.tripId ? await findTrip(t.db, row.tripId) : undefined;
    if (!found) throw new Error("no demo trip");
    return found;
  });

describe("a demo company", () => {
  it("is made on the host only, and never turns into a real one or back", async () => {
    const [row] = await t.db.select().from(tenant).where(eq(tenant.id, demoId));
    expect(row?.demo).toBe(true);
    for (const [id, demo] of [
      [realId, true],
      [demoId, false],
    ] as const) {
      await expect(t.db.update(tenant).set({ demo }).where(eq(tenant.id, id))).rejects.toMatchObject({
        cause: expect.objectContaining({ message: expect.stringContaining("never changes") }),
      });
    }
    // Any other change to it goes through.
    await t.db.update(tenant).set({ name: "Demo Trucking Co" }).where(eq(tenant.id, demoId));
  });

  it("alone may have a code: another company is refused by the command and by the database", async () => {
    for (const slug of ["real", "default"]) {
      for (const what of ["create", "revoke", "show"]) {
        const r = await command(["--tenant", slug, "demo", "code", what]);
        expect(r.code).toBe(4);
        expect(JSON.stringify(r.body)).toContain("not-a-demo");
      }
    }
    await expect(
      runInTenant(realId, () =>
        t.db.insert(demoCode).values({ codeHash: "00", expiresAt: new Date(Date.now() + HOUR) }),
      ),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("only a demo") }),
    });
    expect((await command(["--tenant", "demo", "demo", "code", "create", "--days", "366"])).code).toBe(2);
  });
});

describe("a demo code", () => {
  it("pairs a tablet to a truck with a crew, hours and a trip under way", async () => {
    const made = await makeCode();
    expect(made.server).toBe("https://demo.fleet.test");
    expect(made.link).toContain(encodeURIComponent("https://demo.fleet.test"));
    const days = (new Date(made.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(Math.round(days)).toBe(365);
    // Not at any other company's address, and never in the audit log.
    expect((await pair(made.code, "real")).status).toBe(401);
    const p = await pair(made.code.toLowerCase());
    expect(p.status).toBe(200);
    const { token } = await unlock(p);
    const me = await call("GET", "/v1/me", undefined, token);
    expect(me.body).toMatchObject({ kind: "device", roster: [{ name: expect.stringContaining("Sample") }] });
    const trips = (await call("GET", "/v1/trips", undefined, token)).body.items as Json[];
    expect(trips).toHaveLength(1);
    const full = (await call("GET", `/v1/trips/${trips[0]?.id}`, undefined, token)).body;
    expect(full.status).toBe("in_transit");
    const stops = full.stops as Json[];
    expect(stops).toHaveLength(3);
    expect(stops[0]?.actualDeparture).toBeTruthy();
    expect(stops[1]).toMatchObject({ actualArrival: null });
    expect(new Date(String(stops[1]?.appointmentStart)).getTime()).toBeGreaterThan(Date.now() + 3 * HOUR);
    expect(full.trailers).toHaveLength(1);

    const rows = await inDemo(() =>
      t.db
        .select()
        .from(adminAudit)
        .where(eq(adminAudit.command, "device pair"))
        .orderBy(desc(adminAudit.id)),
    );
    expect(rows[0]).toMatchObject({
      result: "ok",
      detail: { truckId: p.truck.id, deviceId: p.device.id, again: false },
    });
    expect(JSON.stringify(rows)).not.toContain(made.code);
    expect(JSON.stringify(rows)).not.toContain(p.secret);
  });

  it("works again and again, for five tablets at a time, and makes no more devices", async () => {
    const { code } = await makeCode();
    const paired: Paired[] = [];
    for (let i = 0; i < DEMO_TRUCKS; i++) paired.push(await pair(code));
    expect(new Set(paired.map((p) => p.truck.id)).size).toBe(DEMO_TRUCKS);
    const [oldest, second] = paired as [Paired, Paired];
    const was = await unlock(oldest);
    const sixth = await pair(code);
    expect(sixth.truck.id).toBe(oldest.truck.id);
    expect(sixth.device.id).toBe(oldest.device.id);
    expect((await call("GET", "/v1/me", undefined, was.token)).status).toBe(401);
    expect((await unlock(oldest)).status).toBe(401);
    expect((await unlock(second)).status).toBe(200);
    expect((await unlock(sixth)).status).toBe(200);
    const live = await inDemo(() => t.db.select().from(device).where(isNull(device.revokedAt)));
    expect(live).toHaveLength(DEMO_TRUCKS);
    expect((await command(["--tenant", "demo", "demo", "code", "show"])).body).toMatchObject({
      status: "working",
      uses: DEMO_TRUCKS + 1,
    });
  });

  it("gives two tablets at once two trucks", async () => {
    const { code } = await makeCode();
    const both = await Promise.all([pair(code), pair(code)]);
    expect(both.map((p) => p.status)).toEqual([200, 200]);
    expect(both[0]?.truck.id).not.toBe(both[1]?.truck.id);
  });

  it("makes a new device where the office revoked the last", async () => {
    const { code } = await makeCode();
    const paired: Paired[] = [];
    for (let i = 0; i < DEMO_TRUCKS; i++) paired.push(await pair(code));
    const [first] = paired as [Paired];
    expect((await command(["--tenant", "demo", "device", "revoke", first.device.id])).code).toBe(0);
    const again = await pair(code);
    expect(again).toMatchObject({ status: 200, truck: { id: first.truck.id } });
    expect(again.device.id).not.toBe(first.device.id);
  });

  it("stops with its tablets when it is revoked, and when a new one replaces it", async () => {
    const first = await makeCode();
    const p = await pair(first.code);
    const { token } = await unlock(p);
    const second = await makeCode("--days", "30");
    expect((await pair(first.code)).status).toBe(401);
    expect((await call("GET", "/v1/me", undefined, token)).status).toBe(401);
    const q = await pair(second.code);
    const live = await unlock(q);
    const done = await command(["--tenant", "demo", "demo", "code", "revoke"]);
    expect(done.body).toMatchObject({ revoked: true, tabletsRevoked: 1 });
    expect((await pair(second.code)).status).toBe(401);
    expect((await call("GET", "/v1/me", undefined, live.token)).status).toBe(401);
    expect((await unlock(q)).status).toBe(401);
    expect((await command(["--tenant", "demo", "demo", "code", "revoke"])).code).toBe(3);
  });

  it("stops when its time is over", async () => {
    const { code } = await makeCode();
    await inDemo(() =>
      t.db
        .update(demoCode)
        .set({
          createdAt: sql`now() - interval '2 days'`,
          expiresAt: sql`now() - interval '1 second'`,
        })
        .where(isNull(demoCode.revokedAt)),
    );
    expect((await pair(code)).status).toBe(401);
    expect(await inDemo(() => refreshDemo(t.db))).toBeUndefined();
  });
});

describe("the demo's trip", () => {
  it("is made afresh for whoever pairs next, whatever the last one did", async () => {
    const { code } = await makeCode();
    const p = await pair(code);
    const { token } = await unlock(p);
    const before = await tripOf(p.truck.id);
    const [, next] = before.stops;
    const arrived = await call(
      "PATCH",
      `/v1/trips/${before.id}/stops/${next?.id}`,
      { actualArrival: new Date().toISOString() },
      token,
    );
    expect(arrived.status).toBe(200);
    const tip = await call(
      "POST",
      `/v1/trips/${before.id}/stops/${next?.id}/tips`,
      { topic: "other", text: "words from a stranger" },
      token,
    );
    expect(tip.status).toBe(201);
    const queued = await inDemo(() => t.db.select().from(job).where(eq(job.kind, DEMO_RESET_JOB)));
    expect(queued.map((j) => j.payload.truckId)).toContain(p.truck.id);

    // Straight after it was made it is left alone.
    expect(await inDemo(() => resetDemoTruck(t.db, p.truck.id, before.createdAt))).toBe(false);
    const later = new Date(Date.now() + HOUR);
    expect(await inDemo(() => resetDemoTruck(t.db, p.truck.id, later))).toBe(true);
    const after = await tripOf(p.truck.id);
    expect(after.id).not.toBe(before.id);
    expect(after.status).toBe("in_transit");
    const [old] = await inDemo(() => t.db.select().from(trip).where(eq(trip.id, before.id)));
    expect(old?.status).toBe("completed");
    const shown = await inDemo(() =>
      t.db
        .select()
        .from(facilityTip)
        .where(and(eq(facilityTip.source, "crew"), isNull(facilityTip.hiddenAt))),
    );
    expect(shown).toEqual([]);
    const hours = await inDemo(() => t.db.select().from(driverHours));
    expect(hours.length).toBeGreaterThan(DEMO_TRUCKS);
  });

  it("is kept under way while a tablet is in use, and not while it is being used", async () => {
    const { code } = await makeCode();
    const p = await pair(code);
    await call("GET", "/v1/me", undefined, (await unlock(p)).token);
    const before = await tripOf(p.truck.id);
    expect(await inDemo(() => refreshDemo(t.db))).toBe(0);
    // The next stop's appointment has passed.
    expect(await inDemo(() => refreshDemo(t.db, new Date(Date.now() + 8 * HOUR)))).toBe(1);
    expect((await tripOf(p.truck.id)).id).not.toBe(before.id);
    // Nobody has used a tablet for days: nothing is made for nobody.
    expect(await inDemo(() => refreshDemo(t.db, new Date(Date.now() + 80 * HOUR)))).toBe(0);
    const queued = await inDemo(() => t.db.select().from(job).where(eq(job.kind, DEMO_REFRESH_JOB)));
    expect(queued).toHaveLength(1);
  });
});
