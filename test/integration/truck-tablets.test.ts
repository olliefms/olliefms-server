import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_TABLET_SETTINGS, type TabletSettings } from "../../src/core/auth/deviceScopes.js";
import { COMPANY_TABLET_KEY } from "../../src/core/auth/devices.js";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import {
  adminAudit,
  devicePairing,
  device as deviceTable,
  setTenantSetting,
  tenantSetting,
  truck as truckTable,
  truckTablet,
} from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";
import { DEFAULT_DEVICE_SCOPES, enrol, seedTruck, unlock, unlockRequest } from "../helpers/devices.js";
import { createUser, onWire } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// What a company lets its trucks' tablets do, and pairing by a one-time code
// (docs/operations/truck-tablets.md).

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Json = Record<string, unknown>;

let t: TestApp;
let owner: H;
let ownerId: string;

beforeAll(async () => {
  t = await testApp();
  ownerId = (await createUser(t, { username: "boss", password: PASSWORD, roles: ["owner"] })).id;
  owner = (await accessTokenFor(t, "boss")).headers;
});
afterAll(async () => {
  await t?.stop();
});

async function call(method: string, path: string, headers: H, body?: unknown) {
  const res = await t.app.request(path, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as Json, headers: res.headers };
}
const slug = (r: { status: number; body: Json }) =>
  `${r.status} ${String(r.body.type ?? "").replace("https://olliefms.org/problems/", "")}`;

async function tablet(truckId?: string) {
  const id = truckId ?? (await seedTruck(t.db));
  const { device, secret } = await enrol(t, owner, { truckId: id, name: "Cab tablet" });
  return { id: device.id, truckId: id, secret, headers: (await unlock(t.app, device.id, secret)).headers };
}
async function person(roles: never[] | ["dispatcher"], extraScopes?: Scope[]) {
  const username = `p${crypto.randomUUID().slice(0, 8)}`;
  const { id } = await createUser(t, {
    username,
    password: PASSWORD,
    roles,
    ...(extraScopes ? { extraScopes } : {}),
  });
  return { id, username, headers: (await accessTokenFor(t, username)).headers };
}
const company = (patch: Json, headers = owner) => call("PATCH", "/v1/settings/truck-tablets", headers, patch);
const forTruck = (id: string, patch: Json, headers = owner) =>
  call("PATCH", `/v1/trucks/${id}/tablet-settings`, headers, patch);
const tabletOf = async (headers: H) => (await call("GET", "/v1/me", headers)).body.tablet as TabletSettings;
const lastAudit = async (command: string) =>
  (
    await t.db
      .select()
      .from(adminAudit)
      .where(eq(adminAudit.command, command))
      .orderBy(desc(adminAudit.id))
      .limit(1)
  )[0];

describe("what tablets may do", () => {
  it("starts from the built-in default, and says so to the tablet and the office", async () => {
    const d = await tablet();
    expect(await tabletOf(d.headers)).toEqual(DEFAULT_TABLET_SETTINGS);
    expect((await call("GET", "/v1/settings/truck-tablets", owner)).body).toEqual({
      settings: DEFAULT_TABLET_SETTINGS,
      own: {},
      defaults: DEFAULT_TABLET_SETTINGS,
      trucks: [],
    });
    expect((await call("GET", `/v1/devices/${d.id}`, owner)).body).toMatchObject({
      scopes: onWire(DEFAULT_DEVICE_SCOPES),
      ownSettings: false,
    });
  });

  it("follows the company, then the truck, from the next request, with no new pairing", async () => {
    const [a, b] = [await tablet(), await tablet()];
    const off = await call("GET", "/v1/scale-tickets", a.headers);
    expect(slug(off)).toBe("403 tablet-feature-off");
    expect(off.body.features).toEqual(["scaleTickets"]);

    expect((await company({ scaleTickets: true, hours: false })).status).toBe(200);
    expect((await call("GET", "/v1/scale-tickets", a.headers)).status).toBe(200);
    expect(await tabletOf(b.headers)).toMatchObject({ scaleTickets: true, hours: false });

    const own = await forTruck(b.truckId, { scaleTickets: false, locationOffCharger: "paused" });
    expect(own.body).toMatchObject({
      truckId: b.truckId,
      own: { scaleTickets: false, locationOffCharger: "paused" },
      company: { scaleTickets: true, hours: false, locationOffCharger: "less" },
      settings: { scaleTickets: false, hours: false, locationOffCharger: "paused" },
    });
    expect(slug(await call("GET", "/v1/scale-tickets", b.headers))).toBe("403 tablet-feature-off");
    expect((await call("GET", "/v1/scale-tickets", a.headers)).status).toBe(200);
    expect((await call("GET", `/v1/devices/${b.id}`, owner)).body.ownSettings).toBe(true);
    expect((await call("GET", "/v1/settings/truck-tablets", owner)).body.trucks).toEqual([
      {
        truckId: b.truckId,
        unitNumber: `T-${b.truckId}`,
        own: { scaleTickets: false, locationOffCharger: "paused" },
      },
    ]);

    await forTruck(b.truckId, { scaleTickets: null, locationOffCharger: null });
    expect((await call("GET", "/v1/scale-tickets", b.headers)).status).toBe(200);
    expect(await t.db.select().from(truckTablet).where(eq(truckTablet.truckId, b.truckId))).toEqual([]);
    await company({ scaleTickets: null, hours: null });
    expect(await tabletOf(b.headers)).toEqual(DEFAULT_TABLET_SETTINGS);
  });

  it("reads its own trips while check calls, trailers or hours need them, and writes stops only with trip", async () => {
    const d = await tablet();
    const stop = "/v1/trips/00000000-0000-7000-8000-000000000001/stops/00000000-0000-7000-8000-000000000002";
    expect(slug(await call("PATCH", stop, d.headers, { actualArrival: new Date().toISOString() }))).toBe(
      "404 not-found",
    );
    await forTruck(d.truckId, { trip: false });
    expect((await call("GET", "/v1/trips", d.headers)).status).toBe(200);
    const write = await call("PATCH", stop, d.headers, { actualArrival: new Date().toISOString() });
    expect(slug(write)).toBe("403 tablet-feature-off");
    expect(write.body.features).toEqual(["trip"]);
    await forTruck(d.truckId, { checkCalls: false, trailers: false, hours: false });
    const list = await call("GET", "/v1/trips", d.headers);
    expect(list.body.features).toEqual(["trip", "checkCalls", "trailers", "hours"]);
    // Where the truck is and what it drives are always its to say and read.
    expect((await call("GET", "/v1/me/equipment", d.headers)).status).toBe(200);
    const at = { recordedAt: new Date().toISOString(), lat: 35, lng: -90 };
    expect((await call("POST", "/v1/positions", d.headers, { positions: [at] })).status).toBeLessThan(300);
  });

  it("answers a repeated write as done though another feature was switched off since", async () => {
    const d = await tablet();
    const headers = { ...d.headers, "idempotency-key": crypto.randomUUID() };
    const body = { positions: [{ recordedAt: new Date().toISOString(), lat: 35, lng: -90 }] };
    const first = await call("POST", "/v1/positions", headers, body);
    expect(first.status).toBeLessThan(300);
    await forTruck(d.truckId, { trailers: false });
    const again = await call("POST", "/v1/positions", headers, body);
    expect([again.status, again.body]).toEqual([first.status, first.body]);
  });

  it("closes the permit book, which has no scope of its own", async () => {
    const d = await tablet();
    expect((await call("GET", "/v1/me/permit-book", d.headers)).status).toBe(200);
    await forTruck(d.truckId, { permitBook: false });
    for (const path of ["", "/pdf", `/documents/${d.id}/pages/1`]) {
      const res = await call("GET", `/v1/me/permit-book${path}`, d.headers);
      expect(slug(res)).toBe("403 tablet-feature-off");
    }
  });

  it("still answers insufficient_scope for what no tablet may do", async () => {
    const d = await tablet();
    for (const path of ["/v1/devices", "/v1/settings/truck-tablets", "/v1/events", "/v1/invoices"])
      expect(slug(await call("GET", path, d.headers))).toBe("403 insufficient_scope");
  });

  it("gives nothing for a stored value that is not a choice", async () => {
    const d = await tablet();
    await setTenantSetting(t.db, COMPANY_TABLET_KEY, {
      scopes: ["users:write"],
      defects: "true",
      photos: 1,
      "system:admin": true,
      locationSeconds: 0,
      locationOffCharger: "never",
    });
    const me = (await call("GET", "/v1/me", d.headers)).body;
    expect(me.scopes).toEqual(onWire(DEFAULT_DEVICE_SCOPES));
    expect(me.tablet).toEqual(DEFAULT_TABLET_SETTINGS);
    await t.db.delete(tenantSetting).where(eq(tenantSetting.key, COMPANY_TABLET_KEY));
  });

  it("refuses unknown names and values out of range, changing nothing", async () => {
    for (const bad of [
      { scopes: [] },
      { trip: "yes" },
      { locationSeconds: 5 },
      { locationSeconds: 61 },
      { locationOffChargerSeconds: 600 },
      { locationOffCharger: "off" },
    ])
      expect((await company(bad)).status).toBe(400);
    expect((await call("GET", "/v1/settings/truck-tablets", owner)).body.own).toEqual({});
    expect(slug(await forTruck("00000000-0000-7000-8000-00000000dead", { trip: false }))).toBe(
      "404 not-found",
    );
  });

  it("lets dispatch read and not change; switching on needs every truck-device scope, off does not", async () => {
    const dispatcher = await person(["dispatcher"]);
    expect((await call("GET", "/v1/settings/truck-tablets", dispatcher.headers)).status).toBe(200);
    expect(slug(await company({ photos: true }, dispatcher.headers))).toBe("403 insufficient_scope");
    const partial = await person([], [SCOPE.devicesWrite, SCOPE.devicesRead]);
    for (const patch of [{ photos: true }, { photos: null }])
      expect((await company(patch, partial.headers)).body.requiredScope).toBe("olliefms:me:read");
    expect((await company({ trailers: false, locationSeconds: 30 }, partial.headers)).status).toBe(200);
    expect(await lastAudit("tablet settings set")).toMatchObject({
      result: "ok",
      target: "company",
      actorPrincipalId: partial.id,
      detail: { changes: { trailers: false, locationSeconds: 30 }, credentialKind: "token" },
    });
    await company({ trailers: null, locationSeconds: null });
  });

  it("keeps both of two changes made at once", async () => {
    await Promise.all([
      company({ photos: true }),
      company({ defects: true }),
      company({ scaleTickets: true }),
    ]);
    expect((await call("GET", "/v1/settings/truck-tablets", owner)).body.own).toEqual({
      photos: true,
      defects: true,
      scaleTickets: true,
    });
    await company({ photos: null, defects: null, scaleTickets: null });
  });
});

describe("who is in the truck", () => {
  it("names the seated drivers to its tablet", async () => {
    const d = await tablet();
    const made = await call("POST", "/v1/drivers", owner, { name: "Dale Harris" });
    expect(made.status).toBe(201);
    const seat = await call("PUT", `/v1/trucks/${d.truckId}/roster`, owner, { driverIds: [made.body.id] });
    expect(seat.status).toBe(200);
    expect((await call("GET", "/v1/me", d.headers)).body).toMatchObject({
      truck: { id: d.truckId, unitNumber: `T-${d.truckId}` },
      roster: [{ driverProfileId: made.body.id, name: "Dale Harris" }],
    });
  });
});

describe("pairing codes", () => {
  type Made = { pairing: Json & { id: string }; code: string; link: string };
  const make = async (body: Json, headers = owner) => {
    const res = await call("POST", "/v1/devices/pairing-codes", headers, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as unknown as Made;
  };
  const pair = (code: string, headers: H = {}) => call("POST", "/v1/devices/pair", headers, { code });
  const status = async (id: string) =>
    (await call("GET", `/v1/devices/pairing-codes/${id}`, owner)).body as Json;

  it("pairs a new tablet once: nothing before, a working secret after, nothing again", async () => {
    const truckId = await seedTruck(t.db);
    const before = (await t.db.select().from(deviceTable)).length;
    const { pairing, code, link } = await make({ truckId, name: "Cab 12" });
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    const url = new URL(link);
    expect(url.protocol).toBe("olliefms-cab:");
    expect(url.searchParams.get("code")).toBe(code);
    expect(url.searchParams.get("server")).toBe(t.config.publicBaseUrl);
    expect(pairing).toMatchObject({ truckId, name: "Cab 12", deviceId: null, status: "waiting" });
    expect((await t.db.select().from(deviceTable)).length).toBe(before);

    // As a person types it.
    const typed = code.toLowerCase().replace("-", " ").replace(/0/g, "o").replace(/1/g, "l");
    const done = await pair(typed, { authorization: "Bearer nonsense" });
    expect(done.status).toBe(200);
    expect(done.headers.get("cache-control")).toBe("no-store");
    const { device, truck, secret } = done.body as {
      device: { id: string; name: string };
      truck: Json;
      secret: string;
    };
    expect(device.name).toBe("Cab 12");
    expect(truck).toEqual({ id: truckId, unitNumber: `T-${truckId}` });
    const { headers } = await unlock(t.app, device.id, secret);
    expect((await call("GET", "/v1/me", headers)).body.id).toBe(device.id);
    expect((await call("GET", `/v1/devices/${device.id}`, owner)).body.enrolledBy).toBe(ownerId);
    expect(await status(pairing.id)).toMatchObject({ status: "used", deviceId: device.id });
    expect(slug(await pair(code))).toBe("401 unauthorized");

    const rows = await t.db
      .select()
      .from(adminAudit)
      .where(sql`${adminAudit.detail}->>'pairingId' = ${pairing.id}`);
    expect(rows.map((r) => [r.command, r.result, r.actorPrincipalId])).toEqual([
      ["device pairing-code create", "ok", ownerId],
      ["device pair", "ok", ownerId],
    ]);
    const stored = JSON.stringify([rows, await t.db.select().from(devicePairing)]);
    for (const s of [code, code.replace("-", ""), secret]) expect(stored).not.toContain(s);
  });

  it("gives one tablet the code when two try it at once", async () => {
    const truckId = await seedTruck(t.db);
    const { code } = await make({ truckId, name: "race" });
    const tries = await Promise.all(Array.from({ length: 6 }, () => pair(code)));
    expect(tries.map((r) => r.status).sort()).toEqual([200, 401, 401, 401, 401, 401]);
    expect((await t.db.select().from(deviceTable).where(eq(deviceTable.truckId, truckId))).length).toBe(1);
  });

  it("gives a tablet that exists a new secret, cutting off the old one only when used", async () => {
    const d = await tablet();
    const { pairing, code } = await make({ deviceId: d.id });
    expect(pairing).toMatchObject({ deviceId: d.id, truckId: d.truckId, name: "Cab tablet" });
    expect((await call("GET", "/v1/me", d.headers)).status).toBe(200);
    const done = await pair(code);
    expect((done.body.device as Json).id).toBe(d.id);
    expect((await call("GET", "/v1/me", d.headers)).status).toBe(401);
    expect((await unlockRequest(t.app, d.id, { secret: d.secret })).status).toBe(401);
    expect((await unlockRequest(t.app, d.id, { secret: done.body.secret })).status).toBe(200);
  });

  it("answers a wrong, malformed, cancelled, replaced or expired code alike", async () => {
    const truckId = await seedTruck(t.db);
    const cancelled = await make({ truckId, name: "a" });
    const gone = await call("DELETE", `/v1/devices/pairing-codes/${cancelled.pairing.id}`, owner);
    expect(gone.body.status).toBe("cancelled");
    const replaced = await make({ truckId, name: "b" });
    const expired = await make({ truckId, name: "c" });
    expect((await status(replaced.pairing.id)).status).toBe("cancelled");
    await t.db
      .update(devicePairing)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(devicePairing.id, expired.pairing.id));
    expect((await status(expired.pairing.id)).status).toBe("expired");
    const answers = [];
    for (const code of [cancelled.code, replaced.code, expired.code, "ABCDE-FGH23", "short", "ABCDE-FGHJU"])
      answers.push((await pair(code)).body);
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    // An expired one that nobody cancelled still reads as expired once replaced.
    await make({ truckId, name: "d" });
    expect((await status(expired.pairing.id)).status).toBe("expired");
  });

  it("spends the code of someone who may no longer pair", async () => {
    const maker = await person([], [SCOPE.devicesWrite, ...DEFAULT_DEVICE_SCOPES, ...REST]);
    const demoted = await make({ truckId: await seedTruck(t.db), name: "x" }, maker.headers);
    expect((await cli(t, ["user", "scope", "revoke", maker.username, "devices:write"])).code).toBe(0);
    expect(slug(await pair(demoted.code))).toBe("401 unauthorized");
    expect(await lastAudit("device pair")).toMatchObject({ result: "refused", actorPrincipalId: maker.id });
    expect((await status(demoted.pairing.id)).status).toBe("cancelled");

    const other = await person([], [SCOPE.devicesWrite, ...DEFAULT_DEVICE_SCOPES, ...REST]);
    const disabled = await make({ truckId: await seedTruck(t.db), name: "x" }, other.headers);
    expect((await cli(t, ["user", "disable", other.username])).code).toBe(0);
    expect(slug(await pair(disabled.code))).toBe("401 unauthorized");
  });

  it("spends the code of a truck archived since, like any other bad code", async () => {
    const truckId = await seedTruck(t.db);
    const { pairing, code } = await make({ truckId, name: "x" });
    await t.db.update(truckTable).set({ archivedAt: new Date() }).where(eq(truckTable.id, truckId));
    expect(slug(await pair(code))).toBe("401 unauthorized");
    expect((await status(pairing.id)).status).toBe("cancelled");
    expect((await lastAudit("device pair"))?.result).toBe("refused");
  });

  it("does not revive a device revoked or disabled since", async () => {
    for (const act of ["revoke", "disable"]) {
      const d = await tablet();
      const { code } = await make({ deviceId: d.id });
      const path = act === "revoke" ? `/v1/devices/${d.id}/revoke` : `/v1/principals/${d.id}/disable`;
      expect((await call("POST", path, owner, act === "disable" ? {} : undefined)).status).toBe(200);
      expect(slug(await pair(code))).toBe("401 unauthorized");
      const again = await call("POST", "/v1/devices/pairing-codes", owner, { deviceId: d.id });
      expect(slug(again)).toBe(act === "revoke" ? "409 device-revoked" : "409 device-disabled");
    }
  });

  it("needs devices:write, every truck-device scope, a live truck and no Idempotency-Key", async () => {
    const path = "/v1/devices/pairing-codes";
    const truckId = await seedTruck(t.db);
    const dispatcher = await person(["dispatcher"]);
    expect(slug(await call("POST", path, dispatcher.headers, { truckId, name: "x" }))).toBe(
      "403 insufficient_scope",
    );
    const partial = await person([], [SCOPE.devicesWrite]);
    expect((await call("POST", path, partial.headers, { truckId, name: "x" })).body.requiredScope).toBe(
      "olliefms:me:read",
    );
    const archived = await seedTruck(t.db, { archived: true });
    expect(slug(await call("POST", path, owner, { truckId: archived, name: "x" }))).toBe(
      "409 asset-unavailable",
    );
    const keyed = { ...owner, "idempotency-key": "k" };
    expect((await call("POST", path, keyed, { truckId, name: "x" })).status).toBe(400);
    expect((await call("POST", path, owner, { truckId, name: "x", deviceId: truckId })).status).toBe(400);
    expect(
      await t.db
        .select()
        .from(devicePairing)
        .where(and(eq(devicePairing.truckId, truckId))),
    ).toEqual([]);
  });

  it("refuses a page on another site, whatever the code", async () => {
    const { code } = await make({ truckId: await seedTruck(t.db), name: "x" });
    expect(slug(await pair(code, { origin: "https://evil.example" }))).toBe("403 forbidden");
    expect((await pair(code)).status).toBe(200);
  });
});

// The truck-device scopes that the default settings leave out.
const REST: Scope[] = [
  SCOPE.maintenanceReadSelf,
  SCOPE.maintenanceWriteSelf,
  SCOPE.scaleTicketsReadSelf,
  SCOPE.scaleTicketsWriteSelf,
  SCOPE.blobsReadSelf,
  SCOPE.blobsWriteSelf,
];
