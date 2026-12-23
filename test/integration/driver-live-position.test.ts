import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { trip as tripTable } from "../../src/db/schema/index.js";
import { keepLeg, routesOf } from "../../src/routing/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// Where the truck is, to whoever drives it: on their own trip, while it is
// under way, and nothing else.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type RouteRec = {
  truck: { milesToNextStop: number | null; minutesToNextStop: number | null } | null;
  legs: Array<{ miles: number | null; progress: string; driven: unknown }>;
};
type Latest = { items: Array<{ truck: { id: string }; position: { lat: number; recordedAt: string } }> };

let t: TestApp;
let owner: H;
const people: Record<string, { id: string; headers: H }> = {};
let truck: Rec;
let trip: Rec & { stops: Rec[] };
let tablet: H;

function send(h: H, method: string, path: string, body?: unknown) {
  return t.app.request(path, {
    method,
    headers: { ...h, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function ok<T = Rec>(res: Response | Promise<Response>, status = 200): Promise<T> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return (await r.json()) as T;
}
const place = (lat: number) =>
  ok(
    send(owner, "POST", "/v1/facilities", {
      name: `P${lat}`,
      address: { line1: "1 Main", city: "Dallas", state: "TX" },
      timezone: "America/Chicago",
      lat,
      lng: -96.8,
    }),
    201,
  );
const pointAt = (truckId: string, lat: number, ago: string) =>
  t.db.execute(sql`
    insert into position (truck_id, recorded_at, lat, lng, source, reported_by)
    select ${truckId}::uuid, now() - ${ago}::interval, ${lat}, -96.8, 'device', id from principal limit 1`);
const latest = (h: H, query = "") => ok<Latest>(send(h, "GET", `/v1/positions/latest${query}`));
const route = (h: H) => ok<RouteRec>(send(h, "GET", `/v1/trips/${trip.id}/route`));

beforeAll(async () => {
  t = await testApp({ VALHALLA_URL: "http://valhalla.test" });
  await createUser(t, { username: "lp-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "lp-owner")).headers;
  for (const name of ["dan", "cody", "otto"]) {
    const { id: principalId } = await createUser(t, {
      username: `lp-${name}`,
      password: PASSWORD,
      roles: ["driver"],
    });
    const { id } = await ok(send(owner, "POST", "/v1/drivers", { name, principalId }), 201);
    people[name] = { id, headers: (await accessTokenFor(t, `lp-${name}`)).headers };
  }
  const [a, b, c] = [await place(32), await place(33), await place(34)];
  truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "LP-1" }), 201);
  const other = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "LP-2" }), 201);
  trip = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: truck.id,
      driverId: people.dan?.id,
      coDriverId: people.cody?.id,
      stops: [a, b, c].map((f) => ({ kind: "terminal", facilityId: f.id })),
    }),
    201,
  );
  const legs = (await routesOf(t.db, [{ id: trip.id, previousTripId: null }])).get(trip.id) ?? [];
  for (const l of legs.slice(1)) {
    if (!l.from || !l.to) throw new Error("no coordinates");
    await keepLeg(
      t.db,
      { from: l.from, to: l.to, hazmat: false },
      {
        miles: 100,
        line: [l.from, l.to],
        pace: [
          [0, 0],
          [10, 1200],
          [100, 6600],
        ],
      },
      "valhalla",
    );
  }
  const device = await enrol(t, owner, { truckId: truck.id, name: "Tablet" });
  tablet = (await unlock(t.app, device.device.id, device.secret)).headers;
  await pointAt(truck.id, 32.9, "1 day");
  await pointAt(other.id, 40, "1 minute");
});
afterAll(async () => {
  await t?.stop();
});

const drivers = () => [people.dan?.headers as H, people.cody?.headers as H];
const otto = () => people.otto?.headers as H;

it("shows nothing before the trip is dispatched, nor from before it was", async () => {
  for (const h of drivers()) expect((await latest(h)).items).toEqual([]);
  await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
  for (const h of drivers()) expect((await latest(h)).items).toEqual([]);
  expect((await latest(owner)).items).toHaveLength(2);
});

it("shows the truck to both drivers and its tablet while under way, and to no one else", async () => {
  // As if under way since three hours ago.
  await t.db
    .update(tripTable)
    .set({ dispatchedAt: sql`now() - interval '3 hours'`, crewSince: sql`now() - interval '3 hours'` });
  const at = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
  await ok(
    send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${trip.stops[0]?.id}`, {
      actualArrival: at(2),
      actualDeparture: at(1.5),
    }),
  );
  await pointAt(truck.id, 32.5, "10 minutes");
  const office = await route(owner);
  expect(office.truck?.milesToNextStop).toBeCloseTo(50, 0);
  // The slow last ten miles, and forty at 60 mph.
  expect(office.truck?.minutesToNextStop).toBe(60);
  for (const h of [...drivers(), tablet]) {
    const seen = await route(h);
    expect(seen.truck).toEqual(office.truck);
    expect(seen.legs.map((l) => l.miles)).toEqual([null, null, null]);
    expect(seen.legs[1]?.driven).toEqual(office.legs[1]?.driven);
  }
  for (const h of drivers()) {
    const { items } = await latest(h);
    expect(items).toMatchObject([
      { truck: { id: truck.id, unitNumber: "LP-1" }, position: { lat: 32.5 }, near: "Red Oak, TX" },
    ]);
    expect(items).toEqual((await latest(owner, `?truckId=${truck.id}`)).items);
  }
  const [dan] = drivers() as [H];
  expect((await latest(dan, `?truckId=${truck.id}`)).items).toHaveLength(1);
  const all = await latest(owner);
  const other = all.items.find((i) => i.truck.id !== truck.id)?.truck.id;
  expect((await latest(dan, `?truckId=${other}`)).items).toEqual([]);
  // Not history, and not another driver's.
  expect((await send(dan, "GET", `/v1/positions?truckId=${truck.id}`)).status).toBe(403);
  expect((await latest(otto())).items).toEqual([]);
  expect((await send(otto(), "GET", `/v1/trips/${trip.id}/route`)).status).toBe(404);
  // The tablet reads the trip's route, not the fleet's list.
  expect((await send(tablet, "GET", "/v1/positions/latest")).status).toBe(403);
});

it("does not take the phone of a driver not on the trip for the truck", async () => {
  const [dan] = drivers() as [H];
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [people.otto?.id] }));
  const sent = await send(otto(), "POST", "/v1/positions", {
    positions: [{ recordedAt: new Date().toISOString(), lat: 45, lng: -100 }],
  });
  expect(sent.status, await sent.clone().text()).toBe(200);
  expect((await latest(owner, `?truckId=${truck.id}`)).items[0]?.position.lat).toBe(45);
  for (const h of drivers()) expect((await latest(h)).items[0]?.position.lat).toBe(32.5);
  for (const h of [dan, tablet]) expect((await route(h)).truck?.milesToNextStop).toBeCloseTo(50, 0);
});

it("starts again when the truck, a driver or the trip's state changes", async () => {
  const none = async (hs: H[]) => {
    for (const h of hs) {
      expect((await latest(h)).items).toEqual([]);
      expect((await route(h)).truck).toBeNull();
    }
  };
  const [dan, cody] = drivers() as [H, H];
  const patch = (body: Record<string, unknown>) => ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, body));
  const spare = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: "LP-3" }), 201);
  await pointAt(spare.id, 32.7, "10 minutes");
  await patch({ truckId: spare.id });
  await none([dan, cody]);
  await pointAt(spare.id, 32.8, "0 minutes");
  expect((await latest(dan)).items[0]?.position.lat).toBe(32.8);
  expect((await route(dan)).truck).not.toBeNull();
  await patch({ truckId: truck.id });
  await pointAt(truck.id, 32.6, "0 minutes");
  // Someone new on the trip does not see where it was before them.
  await patch({ coDriverId: people.otto?.id });
  await none([dan, otto()]);
  expect((await latest(cody)).items).toEqual([]);
  await patch({ coDriverId: people.cody?.id });
  await pointAt(truck.id, 32.6, "0 minutes");
  // Notes and stops change nothing of it.
  await patch({ notes: "Call ahead" });
  expect((await latest(dan)).items).toHaveLength(1);
});

it("does not show a stop's back-filled leg from before the crew had it", async () => {
  const [dan] = drivers() as [H];
  await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { notes: "x" }));
  await t.db.execute(
    sql`update position set recorded_at = recorded_at - interval '1 hour' where truck_id = ${truck.id}`,
  );
  expect((await route(owner)).truck).not.toBeNull();
  expect((await route(dan)).truck).toBeNull();
});

it("shows nothing once the trip is delivered", async () => {
  for (const s of trip.stops.slice(1)) {
    const now = new Date().toISOString();
    await ok(
      send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${s.id}`, {
        actualArrival: now,
        actualDeparture: now,
      }),
    );
  }
  await pointAt(truck.id, 33.5, "0 minutes");
  for (const h of [...drivers(), tablet]) expect((await route(h)).truck).toBeNull();
  for (const h of drivers()) expect((await latest(h)).items).toEqual([]);
  // The delivery undone, not what the truck did in between.
  await ok(
    send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${trip.stops.at(-1)?.id}`, { actualDeparture: null }),
  );
  for (const h of drivers()) expect((await latest(h)).items).toEqual([]);
  await pointAt(truck.id, 33.6, "0 minutes");
  for (const h of drivers()) expect((await latest(h)).items).toHaveLength(1);
});
