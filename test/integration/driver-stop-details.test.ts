import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCOPE, type Scope } from "../../src/core/auth/scopes.js";
import { events, facility } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// What a trip tells whoever drives it: what each stop takes to serve, and
// where a chained trip starts. And what it keeps to the office.

const PASSWORD = "correct horse battery";
type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type Stop = Rec & {
  facility: Record<string, unknown>;
  load: Rec | null;
  loadStop: Rec | null;
  reference: string | null;
};
type TripRec = Rec & { stops: Stop[]; origin?: Record<string, unknown> | null };

let t: TestApp;
let owner: H;
let dan: H;
let otto: H;
let danId: string;
let ottoId: string;
let customerId: string;
let plant: Rec;
let store: Rec;
let n = 0;

beforeAll(async () => {
  t = await testApp({});
  await createUser(t, { username: "ds-owner", password: PASSWORD, roles: ["owner"] });
  owner = (await accessTokenFor(t, "ds-owner")).headers;
  const driverUser = async (username: string, name: string) => {
    const { id: principalId } = await createUser(t, { username, password: PASSWORD, roles: ["driver"] });
    const { id } = await ok(send(owner, "POST", "/v1/drivers", { name, principalId }), 201);
    return { id, headers: (await accessTokenFor(t, username)).headers };
  };
  ({ id: danId, headers: dan } = await driverUser("ds-dan", "Dan"));
  ({ id: ottoId, headers: otto } = await driverUser("ds-otto", "Otto"));
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Acme" }), 201)).id;
  plant = await ok(
    send(owner, "POST", "/v1/facilities", {
      name: "Plant 4",
      address: { line1: "100 Mill Rd", line2: "Gate C", city: "Memphis", state: "TN", postalCode: "38103" },
      lat: 35.1,
      lng: -90,
      timezone: "America/Chicago",
      notes: "OFFICE slow to pay detention",
      driverInstructions: "Check in at Gate C.\nDocks 10 to 20.",
      contacts: [
        {
          name: "Shipping",
          role: "Dock",
          phone: "901-555-0100",
          email: "OFFICE@x.test",
          notes: "OFFICE a",
          forDrivers: true,
        },
        { name: "OFFICE Manager", phone: "901-555-0199", notes: "OFFICE b" },
        { name: "OFFICE Buyer", phone: "901-555-0198", forDrivers: false },
      ],
    }),
    201,
  );
  store = await ok(
    send(owner, "POST", "/v1/facilities", {
      name: "Store 9",
      address: { line1: "9 Elm St", city: "Atlanta", state: "GA" },
      timezone: "America/New_York",
      geofencePolygon: [
        { lat: 33.7, lng: -84.4 },
        { lat: 33.7, lng: -84.39 },
        { lat: 33.71, lng: -84.39 },
        { lat: 33.71, lng: -84.4 },
      ],
    }),
    201,
  );
});
afterAll(async () => {
  await t?.stop();
});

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
const read = (h: H, id: string) => ok<TripRec>(send(h, "GET", `/v1/trips/${id}`));

const newLoad = () =>
  ok<Rec & { stops: Rec[] }>(
    send(owner, "POST", "/v1/loads", {
      customerId,
      weightLbs: 43210,
      notes: "OFFICE load note",
      stops: [
        {
          type: "pickup",
          serviceType: "live_load",
          facilityId: plant.id,
          appointmentStart: "2027-03-01T08:00",
          reference: "PU-77",
          notes: "OFFICE stop note",
        },
        {
          type: "delivery",
          facilityId: store.id,
          appointmentKind: "fcfs",
          appointmentStart: "2027-03-02T08:00",
          appointmentEnd: "2027-03-02T12:00",
          reference: "DL-88",
        },
      ],
      rateItems: [{ type: "linehaul", amount: 98765 }],
    }),
    201,
  );
async function newTrip(body: Record<string, unknown>) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `S-${n}` }), 201);
  const trip = await ok<TripRec>(send(owner, "POST", "/v1/trips", { truckId: truck.id, ...body }), 201);
  return { trip, truck };
}
const loadTrip = async (driverId: string, extra: Record<string, unknown> = {}) =>
  newTrip({ driverId, stops: (await newLoad()).stops.map((s) => ({ loadStopId: s.id })), ...extra });
const own = (facilityId: string) => ({ kind: "terminal", facilityId });

describe("a stop, to whoever drives it", () => {
  it("gives a driver and the truck's device what they need, and nothing of the office's", async () => {
    const { trip, truck } = await loadTrip(danId);
    const device = await enrol(t, owner, { truckId: truck.id, name: "Tablet" });
    const tablet = (await unlock(t.app, device.device.id, device.secret)).headers;
    for (const h of [dan, tablet]) {
      const seen = await read(h, trip.id);
      expect(seen.stops[0]).toMatchObject({
        facility: {
          id: plant.id,
          name: "Plant 4",
          city: "Memphis",
          state: "TN",
          address: {
            line1: "100 Mill Rd",
            line2: "Gate C",
            city: "Memphis",
            state: "TN",
            postalCode: "38103",
            country: "US",
          },
          lat: 35.1,
          lng: -90,
          driverInstructions: "Check in at Gate C.\nDocks 10 to 20.",
          contacts: [{ name: "Shipping", role: "Dock", phone: "901-555-0100" }],
        },
        appointmentKind: "appointment",
        serviceType: "live_load",
        reference: "PU-77",
        loadStop: null,
      });
      expect(seen.stops[0]?.facility.contacts).toEqual([
        { name: "Shipping", role: "Dock", phone: "901-555-0100" },
      ]);
      expect(seen.stops[1]).toMatchObject({
        facility: { driverInstructions: null, contacts: [] },
        appointmentKind: "fcfs",
        serviceType: null,
        reference: "DL-88",
      });
      // Not geocoded, so at the middle of its drawing.
      expect(seen.stops[1]?.facility.lat).toBeCloseTo(33.705, 4);
      expect(seen.stops[1]?.facility.lng).toBeCloseTo(-84.395, 4);
      const list = await ok<{ items: Stop[] }>(send(h, "GET", `/v1/trips/${trip.id}/stops`));
      expect(list.items).toEqual(seen.stops);
      const all = await ok(send(h, "GET", "/v1/trips"));
      for (const text of [seen, list, all].map((x) => JSON.stringify(x))) {
        expect(text).not.toMatch(/OFFICE|43210|98765/);
      }
      expect((await send(h, "GET", `/v1/facilities/${plant.id}`)).status).toBe(403);
    }
    expect((await send(otto, "GET", `/v1/trips/${trip.id}`)).status).toBe(404);
    expect((await send(otto, "GET", `/v1/trips/${trip.id}/stops`)).status).toBe(404);
  });

  it("takes the reference back with the stop: skipped, or the trip cancelled", async () => {
    const { trip } = await loadTrip(danId);
    const [first] = trip.stops;
    await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${first?.id}`, { skipped: true }));
    expect((await read(dan, trip.id)).stops.map((s) => s.reference)).toEqual([null, "DL-88"]);
    expect((await read(owner, trip.id)).stops.map((s) => s.reference)).toEqual(["PU-77", "DL-88"]);
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}/stops/${first?.id}`, { skipped: false }));
    expect((await read(dan, trip.id)).stops[0]?.reference).toBe("PU-77");
    await ok(send(owner, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "weather" }));
    expect((await read(dan, trip.id)).stops.map((s) => s.reference)).toEqual([null, null]);
    expect((await read(owner, trip.id)).stops[0]?.reference).toBe("PU-77");
  });

  it("keeps the facility's details out of the trip's events", async () => {
    const { trip } = await loadTrip(danId);
    await ok(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, {
        stops: [...trip.stops.map((s) => ({ id: s.id })), own(plant.id)],
      }),
    );
    const rows = await t.db.select().from(events).where(eq(events.entityId, trip.id));
    const text = JSON.stringify(rows);
    expect(text).toContain("Plant 4");
    expect(text).not.toMatch(/Mill Rd|PU-77|Gate C|555-01/);
  });
});

describe("a facility's driver details", () => {
  it("are set, changed and cleared, and named in its event", async () => {
    const at = `/v1/facilities/${store.id}`;
    const set = await ok(send(owner, "PATCH", at, { driverInstructions: "Rear dock." }));
    expect(set).toMatchObject({ driverInstructions: "Rear dock.", notes: null });
    const again = await ok(send(owner, "PATCH", at, { driverInstructions: "Rear dock." }));
    expect(again.updatedAt).toBe(set.updatedAt);
    expect(await ok(send(owner, "PATCH", at, { driverInstructions: null }))).toMatchObject({
      driverInstructions: null,
    });
    const rows = await t.db.select().from(events).where(eq(events.entityId, store.id));
    expect(rows.map((r) => r.payload)).toContainEqual({
      changed: ["driverInstructions"],
      before: { driverInstructions: null },
      after: { driverInstructions: "Rear dock." },
    });
  });

  it("refuses a contact for drivers with no phone, or with nothing else", async () => {
    for (const contact of [{ name: "Jo", forDrivers: true }, { forDrivers: true }, { forDrivers: false }]) {
      const r = await send(owner, "PATCH", `/v1/facilities/${store.id}`, { contacts: [contact] });
      expect(r.status).toBe(400);
    }
  });
});

describe("where a trip starts", () => {
  it("is where the trip before ends, as routing takes it", async () => {
    const { trip: before } = await loadTrip(danId);
    const { trip } = await newTrip({
      driverId: danId,
      previousTripId: before.id,
      stops: [own(plant.id)],
    });
    const origin = {
      tripId: before.id,
      tripNumber: before.tripNumber,
      facility: { id: store.id, name: "Store 9", city: "Atlanta", state: "GA" },
      timezone: "America/New_York",
      departedAt: null,
    };
    expect(before.origin).toBeNull();
    // The answer to the write, the trip read, and the list.
    expect(trip.origin).toEqual(origin);
    expect((await read(owner, trip.id)).origin).toEqual(origin);
    const list = await ok<{ items: TripRec[] }>(send(dan, "GET", "/v1/trips?limit=100"));
    expect(list.items.find((r) => r.id === trip.id)?.origin).toEqual(origin);

    // The last stop not skipped.
    await ok(send(owner, "PUT", `/v1/trips/${before.id}/dispatch`));
    const last = `/v1/trips/${before.id}/stops/${before.stops[1]?.id}`;
    await ok(send(owner, "PATCH", last, { skipped: true }));
    expect((await read(owner, trip.id)).origin).toMatchObject({
      facility: { name: "Plant 4" },
      timezone: "America/Chicago",
    });
    const first = `/v1/trips/${before.id}/stops/${before.stops[0]?.id}`;
    const left = new Date(Date.now() - 60_000).toISOString();
    await ok(send(owner, "PATCH", first, { actualArrival: left, actualDeparture: left }));
    const departedAt = (await read(owner, trip.id)).origin?.departedAt as string;
    expect(departedAt).toMatch(/-0[56]:00$/);
    expect(Math.abs(Date.parse(departedAt) - Date.parse(left))).toBeLessThan(60_000);
  });

  it("names the trip before only to who may read it", async () => {
    const { trip: before } = await loadTrip(ottoId);
    const { trip } = await newTrip({ driverId: danId, previousTripId: before.id, stops: [own(plant.id)] });
    expect((await read(dan, trip.id)).origin).toEqual({
      tripId: null,
      tripNumber: null,
      facility: { id: null, name: "Store 9", city: "Atlanta", state: "GA" },
      timezone: "America/New_York",
      departedAt: null,
    });
    expect((await read(owner, trip.id)).origin).toMatchObject({
      tripId: before.id,
      facility: { id: store.id },
    });
  });

  it("gives the facility's id when the trip stops there too", async () => {
    const { trip: before } = await loadTrip(ottoId);
    const { trip } = await newTrip({
      driverId: danId,
      previousTripId: before.id,
      stops: [own(store.id), own(plant.id)],
    });
    const seen = await read(dan, trip.id);
    expect(seen.origin).toMatchObject({ tripId: null, facility: { id: store.id } });
    expect(seen.stops[0]).toMatchObject({ facility: { id: store.id } });
  });

  it("keeps the facility's id from a caller shown the trip before without its stops", async () => {
    const { id: principalId } = await createUser(t, {
      username: "ds-both",
      password: PASSWORD,
      roles: ["owner", "driver"],
    });
    const { id: driverId } = await ok(send(owner, "POST", "/v1/drivers", { name: "Bo", principalId }), 201);
    const { trip: before } = await loadTrip(ottoId);
    const { trip } = await newTrip({ driverId, previousTripId: before.id, stops: [own(plant.id)] });
    const narrow = [SCOPE.tripsRead, SCOPE.stopsReadSelf];
    const as = async (scopes: Scope[]) => (await accessTokenFor(t, "ds-both", scopes)).headers;
    const seen = await read(await as(narrow), trip.id);
    expect(seen.origin).toMatchObject({ tripId: before.id, facility: { id: null, name: "Store 9" } });
    const more = await read(await as([...narrow, SCOPE.facilitiesRead]), trip.id);
    expect(more.origin).toMatchObject({ facility: { id: store.id } });
  });

  it("is not known after a cancelled trip, or one with no stops", async () => {
    const { trip: empty } = await newTrip({ driverId: danId });
    const { trip } = await newTrip({ driverId: danId, previousTripId: empty.id, stops: [own(plant.id)] });
    expect(trip.origin).toBeNull();
    const { trip: before } = await newTrip({ driverId: danId, stops: [own(store.id)] });
    const { trip: next } = await newTrip({ driverId: danId, previousTripId: before.id });
    expect(next.origin).not.toBeNull();
    await ok(send(owner, "PUT", `/v1/trips/${before.id}/cancellation`, { reason: "weather" }));
    expect((await read(owner, next.id)).origin).toBeNull();
  });
});

it("reads facilities stored before contacts had the mark as not for drivers", async () => {
  const [row] = await t.db.select().from(facility).where(eq(facility.id, plant.id));
  await t.db
    .update(facility)
    .set({ contacts: (row?.contacts ?? []).map(({ forDrivers: _, ...c }) => c) })
    .where(eq(facility.id, plant.id));
  const { trip } = await loadTrip(danId);
  expect((await read(dan, trip.id)).stops[0]?.facility.contacts).toEqual([]);
});
