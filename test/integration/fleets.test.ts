import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events } from "../../src/db/schema/index.js";
import { fleetZone } from "../../src/fleet/common.js";
import { payZoneOf } from "../../src/settlements/compute.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
// biome-ignore lint/suspicious/noExplicitAny: answers are checked field by field
type Any = any;

let t: TestApp;
let owner: H;
let dispatcher: H;
let onlyDrivers: H;
let onlyAssets: H;
let driver: H;

beforeAll(async () => {
  t = await testApp();
  const signIn = async (role: "owner" | "dispatcher" | "safety" | "driver") => {
    await createUser(t, { username: `fl-${role}`, password: PASSWORD, roles: [role] });
    return (await accessTokenFor(t, `fl-${role}`)).headers;
  };
  owner = await signIn("owner");
  dispatcher = await signIn("dispatcher");
  await createUser(t, { username: "fl-safety", password: PASSWORD, roles: ["safety"] });
  // Either one opens the door; each kind of member asks for its own.
  onlyDrivers = (await accessTokenFor(t, "fl-safety", [SCOPE.driversWrite])).headers;
  onlyAssets = (await accessTokenFor(t, "fl-safety", [SCOPE.assetsWrite])).headers;
  driver = await signIn("driver");
});
afterAll(async () => {
  await t?.stop();
});

async function call(h: H, method: string, path: string, body?: unknown, extra: H = {}) {
  const res = await t.app.request(path, {
    method,
    headers: { ...h, "content-type": "application/json", ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Any };
}
async function made(path: string, body: unknown) {
  const res = await call(owner, "POST", path, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}
const slug = (r: { body: Any }) => String(r.body.type).split("/").pop();
const idsOf = async (path: string) =>
  (await call(owner, "GET", path)).body.items.map((i: { id: string }) => i.id);

describe("fleets", () => {
  it("are named once, ignoring case, and changed only by who runs the company", async () => {
    const otr = await made("/v1/fleets", { name: "Over the road", notes: "48 states" });
    expect(otr).toMatchObject({ drivers: 0, trucks: 0, trailers: 0, archived: false });
    expect(slug(await call(owner, "POST", "/v1/fleets", { name: "OVER THE ROAD" }))).toBe("name-taken");
    expect((await call(dispatcher, "GET", `/v1/fleets/${otr.id}`)).body.name).toBe("Over the road");
    expect((await call(dispatcher, "POST", "/v1/fleets", { name: "Mine" })).status).toBe(403);
    expect((await call(dispatcher, "PATCH", `/v1/fleets/${otr.id}`, { name: "Mine" })).status).toBe(403);
    expect((await call(driver, "GET", "/v1/fleets")).status).toBe(403);
    // A change of case is no clash with itself.
    expect((await call(owner, "PATCH", `/v1/fleets/${otr.id}`, { name: "Over The Road" })).status).toBe(200);
    const [event] = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, otr.id), eq(events.type, "fleet.updated")));
    expect(event?.payload).toMatchObject({
      changed: ["name"],
      before: { name: "Over the road" },
      after: { name: "Over The Road" },
    });
  });

  it("hold drivers, trucks and trailers, each in one at most", async () => {
    const a = await made("/v1/fleets", { name: "Regional" });
    const b = await made("/v1/fleets", { name: "Dedicated" });
    const ana = await made("/v1/drivers", { name: "Ana", fleetId: a.id });
    const ben = await made("/v1/drivers", { name: "Ben" });
    const truck = await made("/v1/trucks", { unitNumber: "F1", fleetId: a.id });
    const trailer = await made("/v1/trailers", { unitNumber: "F2", type: "dry_van" });
    expect(ben.fleetId).toBeNull();
    expect(await idsOf(`/v1/drivers?fleetId=${a.id}`)).toEqual([ana.id]);
    expect(await idsOf(`/v1/trucks?fleetId=${a.id}`)).toEqual([truck.id]);

    const moved = await call(owner, "POST", `/v1/fleets/${b.id}/members`, {
      driverIds: [ana.id, ben.id, ben.id],
      truckIds: [truck.id],
      trailerIds: [trailer.id],
    });
    expect(moved).toMatchObject({ status: 200, body: { drivers: 2, trucks: 1, trailers: 1 } });
    const again = await call(owner, "POST", `/v1/fleets/${b.id}/members`, { driverIds: [ana.id] });
    expect(again.body).toEqual({ drivers: 0, trucks: 0, trailers: 0 });
    expect((await call(owner, "GET", `/v1/fleets/${a.id}`)).body).toMatchObject({ drivers: 0, trucks: 0 });
    expect((await call(owner, "GET", `/v1/fleets/${b.id}`)).body).toMatchObject({
      drivers: 2,
      trucks: 1,
      trailers: 1,
    });
    expect(await idsOf(`/v1/trailers?fleetId=${b.id}`)).toEqual([trailer.id]);
    const out = await call(owner, "PATCH", `/v1/drivers/${ben.id}`, { fleetId: null });
    expect(out.body.fleetId).toBeNull();
  });

  it("take members all or none, and only from who may change them", async () => {
    const f = await made("/v1/fleets", { name: "Local" });
    const cal = await made("/v1/drivers", { name: "Cal" });
    const unit = await made("/v1/trucks", { unitNumber: "F3" });
    const path = `/v1/fleets/${f.id}/members`;
    const nobody = "01900000-0000-7000-8000-000000000000";
    expect(slug(await call(owner, "POST", path, { driverIds: [cal.id, nobody] }))).toBe("driver-unavailable");
    expect((await call(owner, "GET", `/v1/drivers/${cal.id}`)).body.fleetId).toBeNull();
    expect((await call(owner, "POST", path, {})).status).toBe(400);
    expect((await call(owner, "POST", `/v1/fleets/${nobody}/members`, { driverIds: [cal.id] })).status).toBe(
      404,
    );
    expect((await call(driver, "POST", path, { driverIds: [cal.id] })).status).toBe(403);
    for (const [who, may, not] of [
      [onlyDrivers, { driverIds: [cal.id] }, { truckIds: [unit.id] }],
      [onlyAssets, { truckIds: [unit.id] }, { driverIds: [cal.id] }],
    ] as const) {
      expect((await call(who, "POST", path, not)).status).toBe(403);
      expect((await call(who, "POST", path, { ...may, ...not })).status).toBe(403);
      expect((await call(who, "POST", path, may)).status).toBe(200);
    }
    const mixed = await call(owner, "POST", path, { truckIds: [unit.id] }, { "idempotency-key": "fl-1" });
    const replay = await call(owner, "POST", path, { truckIds: [unit.id] }, { "idempotency-key": "fl-1" });
    expect(replay.body).toEqual(mixed.body);
  });

  it("are archived only when empty, and then take nobody", async () => {
    const f = await made("/v1/fleets", { name: "Old" });
    const dee = await made("/v1/drivers", { name: "Dee", fleetId: f.id });
    const path = `/v1/fleets/${f.id}`;
    expect(slug(await call(owner, "PATCH", path, { archived: true }))).toBe("fleet-in-use");
    await call(owner, "PATCH", `/v1/drivers/${dee.id}`, { archived: true });
    expect((await call(owner, "PATCH", path, { archived: true })).body.archived).toBe(true);
    expect(slug(await call(owner, "POST", "/v1/drivers", { name: "Eli", fleetId: f.id }))).toBe(
      "fleet-unavailable",
    );
    // Back from the archive, a driver needs a fleet still in use, or none.
    expect(slug(await call(owner, "PATCH", `/v1/drivers/${dee.id}`, { archived: false }))).toBe(
      "fleet-unavailable",
    );
    const back = await call(owner, "PATCH", `/v1/drivers/${dee.id}`, { archived: false, fleetId: null });
    expect(back).toMatchObject({ status: 200, body: { archived: false, fleetId: null } });
    expect(await idsOf("/v1/fleets")).not.toContain(f.id);
    expect(await idsOf("/v1/fleets?archived=true")).toContain(f.id);
  });

  it("never keep someone put in while being archived", async () => {
    const f = await made("/v1/fleets", { name: "Race" });
    const jo = await made("/v1/drivers", { name: "Jo" });
    const [put, shut] = await Promise.all([
      call(owner, "POST", `/v1/fleets/${f.id}/members`, { driverIds: [jo.id] }),
      call(owner, "PATCH", `/v1/fleets/${f.id}`, { archived: true }),
    ]);
    expect([put.status, shut.status].sort()).toEqual([200, 409]);
  });

  it("narrow the trips to those whose truck or a driver is in one", async () => {
    const f = await made("/v1/fleets", { name: "Trips" });
    const inIt = await made("/v1/drivers", { name: "Fay", fleetId: f.id });
    const co = await made("/v1/drivers", { name: "Gus" });
    const unit = await made("/v1/trucks", { unitNumber: "F4", fleetId: f.id });
    const place = await made("/v1/facilities", {
      name: "Yard",
      address: { line1: "1 Main St", city: "Dallas", state: "TX", postalCode: "75201" },
      timezone: "America/Chicago",
    });
    const stops = [
      { kind: "waypoint", facilityId: place.id },
      { kind: "waypoint", facilityId: place.id },
    ];
    const byDriver = await made("/v1/trips", { driverId: inIt.id, stops });
    const byCo = await made("/v1/trips", { driverId: co.id, coDriverId: inIt.id, stops });
    const byTruck = await made("/v1/trips", { truckId: unit.id, stops });
    await made("/v1/trips", { driverId: co.id, stops });
    expect((await idsOf(`/v1/trips?fleetId=${f.id}`)).sort()).toEqual(
      [byDriver.id, byCo.id, byTruck.id].sort(),
    );
  });
});

describe("the company's time zone", () => {
  it("is its own, else the default terminal's, else UTC", async () => {
    const read = async () => (await call(owner, "GET", "/v1/settings/time-zone")).body;
    expect(await read()).toEqual({ timeZone: null, effectiveTimeZone: "UTC", source: "default" });
    await made("/v1/terminals", { name: "Dallas", timezone: "America/Chicago" });
    expect(await read()).toMatchObject({ effectiveTimeZone: "America/Chicago", source: "terminal" });
    const set = await call(owner, "PUT", "/v1/settings/time-zone", { timeZone: "America/Denver" });
    expect(set.body).toEqual({
      timeZone: "America/Denver",
      effectiveTimeZone: "America/Denver",
      source: "company",
    });
    expect(await fleetZone(t.db)).toBe("America/Denver");
    expect((await call(owner, "GET", "/v1/me")).body.preferences.effectiveTimeZone).toBe("America/Denver");
    expect((await call(dispatcher, "PUT", "/v1/settings/time-zone", { timeZone: null })).status).toBe(403);
    expect((await call(owner, "PUT", "/v1/settings/time-zone", { timeZone: "Mars/Base" })).status).toBe(400);
    const history = (await call(owner, "GET", "/v1/events?limit=200")).body.items;
    expect(history.find((e: Any) => e.type === "company_time_zone.updated")?.payload).toEqual({
      changed: ["timeZone"],
      before: { timeZone: null },
      after: { timeZone: "America/Denver" },
    });
    // A driver with no terminal is paid by the company's days, one with a terminal by its own.
    const [roamer, based] = [
      await made("/v1/drivers", { name: "Hal" }),
      await made("/v1/drivers", { name: "Ida" }),
    ];
    await call(owner, "PATCH", `/v1/drivers/${roamer.id}`, { terminalId: null });
    expect(await payZoneOf(t.db, roamer.id)).toBe("America/Denver");
    expect(await payZoneOf(t.db, based.id)).toBe("America/Chicago");
    const cleared = await call(owner, "PUT", "/v1/settings/time-zone", { timeZone: null });
    expect(cleared.body).toMatchObject({ timeZone: null, source: "terminal" });
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/fleets");
});
