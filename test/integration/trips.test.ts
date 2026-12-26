import { and, asc, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, principal } from "../../src/db/schema/index.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type StopRec = { id: string; position: number; [k: string]: unknown };

let t: TestApp;
let owner: H;
let dispatcher: H;
let driverUser: H;
let otherDriverUser: H;
let customerId: string;
let fortWorth: string; // America/Chicago
let fairburn: string; // America/New_York
let atlanta: string; // America/New_York
let terminalId: string;
let dan: Rec; // linked to tr-driver
let eve: Rec; // linked to tr-other
let n = 0;

beforeAll(async () => {
  t = await testApp();
  await createUser(t, { username: "tr-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "tr-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "tr-driver", password: PASSWORD, roles: ["driver"] });
  await createUser(t, { username: "tr-other", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "tr-owner")).headers;
  dispatcher = (await accessTokenFor(t, "tr-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Landstar Dedicated" }), 201)).id;
  const place = async (name: string, city: string, state: string, timezone: string) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city, state },
          lat: 33,
          lng: -90,
          timezone,
        }),
        201,
      )
    ).id;
  fortWorth = await place("Google Fort Worth", "Fort Worth", "TX", "America/Chicago");
  fairburn = await place("Nefab", "Fairburn", "GA", "America/New_York");
  atlanta = await place("Pilot Atlanta", "Atlanta", "GA", "America/New_York");
  terminalId = (
    await ok(
      send(owner, "POST", "/v1/terminals", {
        name: "Home",
        timezone: "America/Chicago",
        isDefault: true,
        payRates: { loadedRatePerMile: 0.6, deadheadRatePerMile: 0.4, extraStopFee: 50 },
      }),
      201,
    )
  ).id;
  const principalOf = async (username: string) =>
    (await t.db.select({ id: principal.id }).from(principal).where(eq(principal.username, username)))[0]?.id;
  dan = await ok(
    send(owner, "POST", "/v1/drivers", {
      name: "Dan Driver",
      principalId: await principalOf("tr-driver"),
      terminalId,
      payRates: { loadedRatePerMile: 0.65, detentionRatePerHour: 20, freeDwellMinutes: 120 },
    }),
    201,
  );
  eve = await ok(
    send(owner, "POST", "/v1/drivers", { name: "Eve Other", principalId: await principalOf("tr-other") }),
    201,
  );
  // Tokens after the link, so they carry the driver profile.
  driverUser = (await accessTokenFor(t, "tr-driver")).headers;
  otherDriverUser = (await accessTokenFor(t, "tr-other")).headers;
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

async function ok(res: Response | Promise<Response>, status = 200): Promise<Rec> {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  return r.status === 204 ? ({} as Rec) : ((await r.json()) as Rec);
}

async function refused(res: Response | Promise<Response>, status: number, slug: string) {
  const r = await res;
  expect(r.status, await r.clone().text()).toBe(status);
  expect(((await r.json()) as { type: string }).type).toBe(`${PROBLEM}${slug}`);
}

const stopsOf = (r: Rec) => r.stops as StopRec[];

// A load from Fort Worth to Fairburn, the pickup two hours ago.
async function newLoad(extra: Record<string, unknown> = {}) {
  return ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      specialInstructions: "Call 30 minutes out.",
      notes: "Office only.",
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: "2026-12-04T15:00", reference: "PU-1" },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2026-12-05T09:00", label: "Bldg 1A" },
      ],
      rateItems: [{ type: "linehaul", amount: 2000 }],
      ...extra,
    }),
    201,
  );
}

// A truck with drivers seated and a trailer hooked.
async function rig(driverIds: string[]) {
  n += 1;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `T-${n}` }), 201);
  const trailer = await ok(
    send(owner, "POST", "/v1/trailers", { unitNumber: `TR-${n}`, type: "dry_van" }),
    201,
  );
  if (driverIds.length) await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds }));
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/trailers`, { trailerIds: [trailer.id] }));
  return { truck, trailer };
}

const loadTrip = (l: Rec, extra: Record<string, unknown> = {}) =>
  ok(
    send(dispatcher, "POST", "/v1/trips", {
      internalNotes: "Broker is slow to pay.",
      notes: "Gate code 1234.",
      stops: stopsOf(l).map((s) => ({ loadStopId: s.id })),
      ...extra,
    }),
    201,
  );

const stop = (h: H, trip: Rec, i: number, body: Record<string, unknown>) =>
  send(h, "PATCH", `/v1/trips/${trip.id}/stops/${stopsOf(trip)[i]?.id}`, body);

// A driver of their own, on no other trip.
const freshDriver = async () => {
  n += 1;
  return ok(send(owner, "POST", "/v1/drivers", { name: `Fresh ${n}` }), 201);
};

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

describe("trips", () => {
  it("creates an assigned trip from a load, the truck bringing its crew and trailer", async () => {
    const l = await newLoad();
    const { truck, trailer } = await rig([dan.id as string]);
    const trip = await loadTrip(l, { truckId: truck.id });
    expect(trip).toMatchObject({
      status: "assigned",
      truck: { id: truck.id },
      drivers: [{ id: dan.id, name: "Dan Driver" }],
      trailers: [{ id: trailer.id }],
      internalNotes: "Broker is slow to pay.",
    });
    expect(trip.tripNumber).toMatch(/^TR-\d{4}-\d{4}$/);
    const [pickup, delivery] = stopsOf(trip);
    expect(pickup).toMatchObject({
      type: "pickup",
      name: "Google Fort Worth",
      timezone: "America/Chicago",
      appointmentStart: "2026-12-04T15:00:00-06:00",
      load: {
        id: l.id,
        loadNumber: l.loadNumber,
        hazmat: false,
        specialInstructions: "Call 30 minutes out.",
      },
      loadStop: { reference: "PU-1" },
    });
    // The load stop's label stands in for the facility's name.
    expect(delivery).toMatchObject({ type: "delivery", name: "Bldg 1A" });
    // The load shows which trip works each stop.
    const after = await ok(send(owner, "GET", `/v1/loads/${l.id}`));
    expect(stopsOf(after)[0]?.trip).toMatchObject({ id: trip.id, actualArrival: null });
    expect(after.deliveredAt).toBeNull();
  });

  it("shows a driver their own trips only, with the driver-facing fields", async () => {
    const l = await newLoad();
    const { truck } = await rig([dan.id as string]);
    const trip = await loadTrip(l, { truckId: truck.id });
    const mine = await ok(send(driverUser, "GET", `/v1/trips/${trip.id}`));
    expect(mine.internalNotes).toBeUndefined();
    expect(mine.pay).toBeUndefined();
    expect(mine.notes).toBe("Gate code 1234.");
    expect(stopsOf(mine)[0]).toMatchObject({ load: { loadNumber: l.loadNumber }, loadStop: null });
    const list = await ok(send(driverUser, "GET", "/v1/trips"));
    expect((list.items as Rec[]).map((r) => r.id)).toContain(trip.id);
    // The load itself: its number and instructions only.
    const seen = await ok(send(driverUser, "GET", `/v1/loads/${l.id}`));
    expect(seen).toEqual({
      id: l.id,
      loadNumber: l.loadNumber,
      hazmat: false,
      specialInstructions: "Call 30 minutes out.",
    });
    // Someone else's trip and load are not found.
    await refused(send(otherDriverUser, "GET", `/v1/trips/${trip.id}`), 404, "not-found");
    await refused(send(otherDriverUser, "GET", `/v1/loads/${l.id}`), 404, "not-found");
    expect((await ok(send(otherDriverUser, "GET", "/v1/trips"))).items).toEqual([]);
  });

  it("journals old and new values, shown per field as the trip is", async () => {
    const l = await newLoad();
    const trip = await loadTrip(l);
    await ok(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, {
        internalNotes: "Broker pays fast now.",
        payRates: { loadedRatePerMile: 0.7 },
      }),
    );
    const updated = async (h: H) => {
      const page = await ok(send(h, "GET", `/v1/events?entityId=${trip.id}`));
      return (page.items as { type: string; payload: Record<string, unknown> }[]).find(
        (e) => e.type === "trip.updated",
      )?.payload;
    };
    expect(await updated(owner)).toMatchObject({
      changed: ["internalNotes", "payRates"],
      before: { internalNotes: "Broker is slow to pay.", payRates: { loadedRatePerMile: null } },
      after: { internalNotes: "Broker pays fast now.", payRates: { loadedRatePerMile: 0.7 } },
    });
    // The dispatcher sees office notes but not pay rates on the trip, and so in its events.
    expect(await updated(dispatcher)).toMatchObject({
      changed: ["internalNotes", "payRates"],
      before: { internalNotes: "Broker is slow to pay." },
      after: { internalNotes: "Broker pays fast now." },
    });
    expect((await updated(dispatcher))?.after).not.toHaveProperty("payRates");
  });

  it("runs a trip: dispatch, stops in order, in transit, delivered; then the load invoices", async () => {
    const l = await newLoad();
    const { truck } = await rig([dan.id as string]);
    let trip = await loadTrip(l, { truckId: truck.id });
    // Freight loads wait for the delivery.
    await refused(send(owner, "POST", "/v1/invoices", { loadId: l.id }), 409, "load-not-delivered");
    // Nothing is recorded before dispatch.
    await refused(stop(driverUser, trip, 0, { actualArrival: minutesAgo(300) }), 409, "trip-state");
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    expect(trip.status).toBe("dispatched");
    // Stops are worked in order.
    await refused(stop(driverUser, trip, 1, { actualArrival: minutesAgo(60) }), 409, "stop-order");
    // A driver writes times and ETA only.
    await refused(stop(driverUser, trip, 0, { label: "Dock 4" }), 403, "insufficient_scope");
    await refused(stop(driverUser, trip, 0, { actualArrival: minutesAgo(-60) }), 400, "validation");
    trip = await ok(stop(driverUser, trip, 0, { actualArrival: minutesAgo(300) }));
    expect(trip.status).toBe("dispatched");
    trip = await ok(stop(driverUser, trip, 0, { actualDeparture: minutesAgo(30) }));
    expect(trip.status).toBe("in_transit");
    expect(stopsOf(trip)[0]?.dwellMinutes).toBe(270);
    trip = await ok(stop(driverUser, trip, 1, { eta: minutesAgo(-120) }));
    trip = await ok(
      stop(driverUser, trip, 1, { actualArrival: minutesAgo(20), actualDeparture: minutesAgo(10) }),
    );
    expect(trip.status).toBe("delivered");
    expect(trip.deliveredAt).not.toBeNull();
    const loaded = await ok(send(owner, "GET", `/v1/loads/${l.id}`));
    expect(loaded.deliveredAt).toBe(trip.deliveredAt);
    await ok(send(owner, "POST", "/v1/invoices", { loadId: l.id }), 201);
    // An invoiced load stays delivered.
    await refused(stop(dispatcher, trip, 1, { actualDeparture: null }), 409, "load-invoiced");
    // The office closes the trip; it is then fixed until reopened.
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/completion`));
    expect(trip.status).toBe("completed");
    await refused(stop(dispatcher, trip, 1, { eta: null }), 409, "trip-state");
    trip = await ok(send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { notes: "Thanks!" }));
    expect(trip.notes).toBe("Thanks!");
    const types = (
      await t.db
        .select({ type: events.type, payload: events.payload })
        .from(events)
        .where(eq(events.entityId, trip.id))
        .orderBy(asc(events.id))
    ).map((e) => e.type);
    expect(types[0]).toBe("trip.created");
    expect(types.every((x) => x.startsWith("trip."))).toBe(true);
  });

  it("keeps a load stop on one live trip, and a used load from deletion or cancellation", async () => {
    const l = await newLoad();
    const first = await loadTrip(l);
    await refused(
      send(dispatcher, "POST", "/v1/trips", { stops: [{ loadStopId: stopsOf(l)[1]?.id }] }),
      409,
      "load-stop-on-trip",
    );
    await refused(send(owner, "DELETE", `/v1/loads/${l.id}`), 409, "load-on-trip");
    await refused(
      send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "weather" }),
      409,
      "load-on-trip",
    );
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}`, { stops: [{ id: stopsOf(l)[0]?.id }] }),
      409,
      "load-on-trip",
    );
    // Once the trip is cancelled, another trip may carry the stops, and the load can be cancelled.
    await ok(
      send(dispatcher, "PUT", `/v1/trips/${first.id}/cancellation`, { reason: "no_driver_available" }),
    );
    const second = await loadTrip(l);
    await refused(send(dispatcher, "DELETE", `/v1/trips/${first.id}/cancellation`), 409, "load-stop-on-trip");
    await ok(send(owner, "DELETE", `/v1/trips/${second.id}`), 204);
    await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "weather" }));
  });

  it("TONUs a dispatched trip, stamping the release, and leaves the load to the office", async () => {
    const l = await newLoad();
    const { truck } = await rig([]);
    let trip = await loadTrip(l, { truckId: truck.id, driverId: eve.id });
    await refused(
      send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "tonu" }),
      409,
      "trip-state",
    );
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(stop(otherDriverUser, trip, 0, { actualArrival: minutesAgo(200) }));
    trip = await ok(
      send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, {
        reason: "tonu",
        releasedAt: minutesAgo(20),
      }),
    );
    expect(trip).toMatchObject({ status: "cancelled", cancellation: { reason: "tonu" } });
    expect(stopsOf(trip)[0]?.dwellMinutes).toBe(180);
    const after = await ok(send(owner, "GET", `/v1/loads/${l.id}`));
    expect(after.status).toBe("open");
    await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "tonu" }));
    // A trip that was dispatched has history.
    await refused(send(owner, "DELETE", `/v1/trips/${trip.id}`), 409, "trip-in-use");
  });

  it("edits stops in place: labels, adding and reordering, with reached stops kept first (issue #20)", async () => {
    const l = await newLoad();
    const { truck } = await rig([]);
    const before = await ok(
      send(dispatcher, "POST", "/v1/trips", { truckId: truck.id, driverId: eve.id }),
      201,
    );
    let trip = await loadTrip(l, { truckId: null, previousTripId: before.id });
    const [pickup, delivery] = stopsOf(trip);
    trip = await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, {
        stops: [
          { id: pickup?.id },
          { kind: "fuel", facilityId: atlanta, label: "Fuel here" },
          { id: delivery?.id, label: "Bldg 2A-DC" },
        ],
      }),
    );
    expect(stopsOf(trip).map((s) => [s.id, s.name])).toEqual([
      [pickup?.id, "Google Fort Worth"],
      [expect.any(String), "Fuel here"],
      [delivery?.id, "Bldg 2A-DC"],
    ]);
    expect(trip.previousTripId).toBe(before.id);
    // Changing one stop's notes changes nothing else.
    const fuel = stopsOf(trip)[1] as StopRec;
    const edited = await ok(stop(dispatcher, trip, 1, { notes: "Use lane 3" }));
    expect({ ...edited, stops: undefined, updatedAt: undefined }).toEqual({
      ...trip,
      stops: undefined,
      updatedAt: undefined,
    });
    expect(stopsOf(edited)[1]).toMatchObject({ id: fuel.id, notes: "Use lane 3", label: "Fuel here" });
    // Once a stop is reached, it stays first.
    trip = await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { truckId: truck.id, driverId: eve.id }),
    );
    await ok(send(dispatcher, "PUT", `/v1/trips/${before.id}/cancellation`, { reason: "other", note: "x" }));
    await refused(send(dispatcher, "POST", "/v1/trips", { previousTripId: before.id }), 409, "trip-chain");
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${before.id}`, { previousTripId: trip.id }),
      409,
      "trip-chain",
    );
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(stop(dispatcher, trip, 0, { actualArrival: minutesAgo(30) }));
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, {
        stops: [{ id: fuel.id }, { id: pickup?.id }, { id: delivery?.id }],
      }),
      409,
      "stop-order",
    );
    // A stop not reached can be skipped; the next one is then free to arrive.
    trip = await ok(stop(dispatcher, trip, 0, { actualDeparture: minutesAgo(20) }));
    trip = await ok(stop(dispatcher, trip, 1, { skipped: true }));
    trip = await ok(stop(dispatcher, trip, 2, { actualArrival: minutesAgo(5) }));
    expect(stopsOf(trip)[1]?.skipped).toBe(true);
    expect(trip.status).toBe("in_transit");
  });

  it("never undoes a delivery or a TONU by cancelling or reinstating, and fixes reached load stops", async () => {
    const l = await newLoad();
    const { truck } = await rig([]);
    // A fuel stop first: leaving it is not freight aboard, but it is history.
    let trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        truckId: truck.id,
        driverId: (await freshDriver()).id,
        stops: [{ kind: "fuel", facilityId: atlanta }, ...stopsOf(l).map((s) => ({ loadStopId: s.id }))],
      }),
      201,
    );
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(
      stop(dispatcher, trip, 0, { actualArrival: minutesAgo(300), actualDeparture: minutesAgo(290) }),
    );
    expect(trip.status).toBe("dispatched");
    await refused(
      send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "weather" }),
      409,
      "trip-state",
    );
    // The load's pickup, once reached, keeps its type, place and time; its notes still change.
    trip = await ok(stop(dispatcher, trip, 1, { actualArrival: minutesAgo(200) }));
    const pickup = stopsOf(l)[0] as StopRec;
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${pickup.id}`, { facilityId: atlanta }),
      409,
      "load-on-trip",
    );
    await refused(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${pickup.id}`, { appointmentStart: "2026-12-04T16:00" }),
      409,
      "load-on-trip",
    );
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}/stops/${pickup.id}`, { notes: "Dock 9" }));
    // The delivery, not reached, still moves.
    await ok(send(owner, "PATCH", `/v1/loads/${l.id}/stops/${stopsOf(l)[1]?.id}`, { facilityId: atlanta }));
  });

  it("brings a TONU'd trip back waiting at the stop, with nothing aboard", async () => {
    const l = await newLoad();
    const { truck } = await rig([]);
    let trip = await loadTrip(l, { truckId: truck.id, driverId: (await freshDriver()).id });
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(stop(dispatcher, trip, 0, { actualArrival: minutesAgo(200) }));
    trip = await ok(
      send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, {
        reason: "tonu",
        releasedAt: minutesAgo(20),
      }),
    );
    expect(stopsOf(trip)[0]?.actualDeparture).not.toBeNull();
    // A cancelled trip takes notes only.
    await refused(send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { loadedMiles: 500 }), 409, "trip-state");
    await ok(send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { notes: "Shipper not ready" }));
    trip = await ok(send(dispatcher, "DELETE", `/v1/trips/${trip.id}/cancellation`));
    expect(trip.status).toBe("dispatched");
    expect(trip.startedAt).toBeNull();
    expect(stopsOf(trip)[0]).toMatchObject({ actualDeparture: null });
    expect(stopsOf(trip)[0]?.actualArrival).not.toBeNull();
  });

  it("lets a skipped stop go, and keeps a driver's load list to paging", async () => {
    const l = await newLoad();
    const { truck } = await rig([dan.id as string]);
    let trip = await loadTrip(l, { truckId: truck.id });
    expect(((await ok(send(driverUser, "GET", "/v1/loads"))).items as Rec[]).map((x) => x.id)).toContain(
      l.id,
    );
    for (const query of [
      "q=PU",
      `customerId=${customerId}`,
      "status=open",
      "tag=x",
      `facilityId=${fortWorth}`,
    ]) {
      await refused(send(driverUser, "GET", `/v1/loads?${query}`), 403, "insufficient_scope");
    }
    // Skipping both stops lets the load go.
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(stop(dispatcher, trip, 0, { skipped: true }));
    trip = await ok(stop(dispatcher, trip, 1, { skipped: true }));
    expect(((await ok(send(driverUser, "GET", "/v1/loads"))).items as Rec[]).map((x) => x.id)).not.toContain(
      l.id,
    );
    await ok(send(owner, "PUT", `/v1/loads/${l.id}/cancellation`, { reason: "weather" }));
    // Dan is free again for the tests after this one.
    await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/cancellation`, { reason: "customer_cancelled" }));
  });

  it("asks for a time zone when a trip's own stop moves to a place without one, keeping local times", async () => {
    const nowhere = (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name: "New Yard",
          // Texas spans two zones, so it gets no provisional one.
          address: { line1: "2 Main St", city: "X", state: "TX" },
        }),
        201,
      )
    ).id;
    let trip = await ok(
      send(dispatcher, "POST", "/v1/trips", {
        stops: [{ kind: "terminal", facilityId: fortWorth, appointmentStart: "2026-12-10T08:00" }],
      }),
      201,
    );
    await refused(stop(dispatcher, trip, 0, { facilityId: nowhere }), 409, "facility-unavailable");
    trip = await ok(stop(dispatcher, trip, 0, { facilityId: atlanta }));
    expect(stopsOf(trip)[0]?.appointmentStart).toBe("2026-12-10T08:00:00-05:00");
  });

  it("books appointments later: to be scheduled stops, first come first served, and dispatch waiting on the first", async () => {
    // A stop to be scheduled has no times; a first come, first served one needs its window.
    await refused(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          {
            type: "pickup",
            facilityId: fortWorth,
            appointmentKind: "fcfs",
            appointmentStart: "2026-12-10T08:00",
          },
        ],
      }),
      400,
      "validation",
    );
    await refused(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [{ type: "delivery", facilityId: fairburn, appointmentStart: "2026-12-10T08:00" }],
      }),
      400,
      "validation",
    );
    await refused(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: fortWorth, appointmentStart: "2026-12-10T08:00" },
          { type: "delivery", facilityId: fairburn, appointmentStart: "2026-12-09T08:00" },
        ],
      }),
      400,
      "validation",
    );
    const l = await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [
          { type: "pickup", facilityId: fortWorth, appointmentKind: "to_schedule" },
          { type: "delivery", facilityId: fairburn },
        ],
      }),
      201,
    );
    expect(stopsOf(l).map((x) => [x.appointmentKind, x.appointmentStart])).toEqual([
      ["to_schedule", null],
      ["to_schedule", null],
    ]);
    let trip = await loadTrip(l, { truckId: (await rig([])).truck.id, driverId: (await freshDriver()).id });
    expect(trip.unscheduledStops).toBe(2);
    await refused(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`), 409, "stop-unscheduled");
    // Booking the pickup as a first come, first served window lets it go; the delivery is still a warning.
    const booked = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${stopsOf(l)[0]?.id}`, {
        appointmentKind: "fcfs",
        appointmentStart: "2026-12-10T08:00",
        appointmentEnd: "2026-12-10T14:00",
      }),
    );
    expect(stopsOf(booked)[0]).toMatchObject({
      appointmentKind: "fcfs",
      appointmentStart: "2026-12-10T08:00:00-06:00",
    });
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    expect(trip.unscheduledStops).toBe(1);
    expect(stopsOf(trip).map((x) => x.unscheduled)).toEqual([false, true]);
    // Giving a time books the delivery.
    const delivery = await ok(
      send(owner, "PATCH", `/v1/loads/${l.id}/stops/${stopsOf(l)[1]?.id}`, {
        appointmentStart: "2026-12-11T09:00",
      }),
    );
    expect(stopsOf(delivery)[1]?.appointmentKind).toBe("appointment");
  });

  it("dispatches the next trip in the chain on delivery, and keeps equipment on one moving trip", async () => {
    const carl = await ok(send(owner, "POST", "/v1/drivers", { name: "Chain Carl" }), 201);
    const { truck } = await rig([carl.id]);
    const a = await loadTrip(await newLoad(), { truckId: truck.id });
    const b = await loadTrip(await newLoad(), { truckId: truck.id, previousTripId: a.id });
    await ok(send(dispatcher, "PUT", `/v1/trips/${a.id}/dispatch`));
    await refused(send(dispatcher, "PUT", `/v1/trips/${b.id}/dispatch`), 409, "on-another-trip");
    // Archiving a driver on an open trip is refused.
    await refused(send(owner, "PATCH", `/v1/drivers/${carl.id}`, { archived: true }), 409, "driver-in-use");
    let trip = await ok(send(dispatcher, "GET", `/v1/trips/${a.id}`));
    trip = await ok(
      stop(dispatcher, trip, 0, { actualArrival: minutesAgo(50), actualDeparture: minutesAgo(40) }),
    );
    trip = await ok(
      stop(dispatcher, trip, 1, { actualArrival: minutesAgo(10), actualDeparture: minutesAgo(5) }),
    );
    expect(trip.status).toBe("delivered");
    expect((await ok(send(dispatcher, "GET", `/v1/trips/${b.id}`))).status).toBe("dispatched");
  });

  it("lets a truck's device see and work its trips, crediting the seated drivers", async () => {
    const gus = await ok(send(owner, "POST", "/v1/drivers", { name: "Gus" }), 201);
    const { truck } = await rig([gus.id]);
    const l = await newLoad();
    let trip = await loadTrip(l, { truckId: truck.id });
    const device = await enrol(t, owner, { truckId: truck.id, name: "Cab tablet" });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    expect(((await ok(send(headers, "GET", "/v1/trips"))).items as Rec[]).map((r) => r.id)).toEqual([
      trip.id,
    ]);
    expect(await ok(send(headers, "GET", `/v1/loads/${l.id}`))).toEqual({
      id: l.id,
      loadNumber: l.loadNumber,
      hazmat: false,
      specialInstructions: "Call 30 minutes out.",
    });
    const shown = await ok(send(headers, "GET", `/v1/trips/${trip.id}/stops`));
    expect((shown.items as StopRec[]).map((x) => x.id)).toEqual(stopsOf(trip).map((x) => x.id));
    trip = await ok(send(dispatcher, "PUT", `/v1/trips/${trip.id}/dispatch`));
    await ok(stop(headers, trip, 0, { actualArrival: minutesAgo(10) }));
    const [last] = await t.db
      .select({ payload: events.payload })
      .from(events)
      .where(eq(events.entityId, trip.id))
      .orderBy(desc(events.id))
      .limit(1);
    expect(last?.payload).toMatchObject({ changed: ["stops"], onBehalfOf: [gus.id] });
  });

  it("works out each driver's pay from the trip, driver and terminal rates", async () => {
    // Five minutes late for the pickup: within the trip's 15-minute grace.
    const l = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(305) },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2099-12-07T09:00" },
      ],
    });
    const { truck } = await rig([dan.id as string]);
    let trip = await loadTrip(l, { truckId: truck.id, loadedMiles: 810, deadheadMiles: 40 });
    await refused(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}`, { payRates: { extraStopFee: 10 } }),
      403,
      "insufficient_scope",
    );
    expect(trip.pay).toBeUndefined(); // the dispatcher has no pay:read
    trip = await ok(
      send(owner, "PATCH", `/v1/trips/${trip.id}`, {
        payRates: { deadheadRatePerMile: 0.5, lateGraceMinutes: 15 },
      }),
    );
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    trip = await ok(
      stop(owner, trip, 0, { actualArrival: minutesAgo(300), actualDeparture: minutesAgo(90) }),
    );
    const [pay] = trip.pay as Array<Record<string, unknown>>;
    expect(pay).toMatchObject({
      driverId: dan.id,
      rates: {
        loadedRatePerMile: { value: 0.65, source: "driver" },
        deadheadRatePerMile: { value: 0.5, source: "trip" },
        extraStopFee: { value: 50, source: "terminal" },
      },
      loaded: { miles: 810, amount: 526.5 },
      deadhead: { miles: 40, amount: 20 },
      extraStops: { count: 0, amount: 0 },
      detention: { minutes: 90, amount: 30 },
      total: 576.5,
    });
  });

  it("pays detention from the appointment at service stops only, and a TONU flat with no loaded miles", async () => {
    const driverId = (
      await ok(
        send(owner, "POST", "/v1/drivers", {
          name: "Paid Pat",
          payRates: {
            loadedRatePerMile: 1,
            deadheadRatePerMile: 1,
            detentionRatePerHour: 60,
            freeDwellMinutes: 60,
            lateGraceMinutes: 15,
            tonuPay: 150,
          },
        }),
        201,
      )
    ).id;
    // Early at the pickup: the clock starts at the 200-minutes-ago appointment.
    const early = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(200) },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2099-12-07T09:00" },
      ],
    });
    let trip = await ok(
      send(owner, "POST", "/v1/trips", {
        truckId: (await rig([])).truck.id,
        driverId,
        loadedMiles: 100,
        deadheadMiles: 40,
        stops: [{ kind: "fuel", facilityId: atlanta }, ...stopsOf(early).map((x) => ({ loadStopId: x.id }))],
      }),
      201,
    );
    trip = await ok(send(owner, "PUT", `/v1/trips/${trip.id}/dispatch`));
    // Three hours at a fuel stop earns no detention.
    trip = await ok(
      stop(owner, trip, 0, { actualArrival: minutesAgo(500), actualDeparture: minutesAgo(320) }),
    );
    trip = await ok(
      stop(owner, trip, 1, { actualArrival: minutesAgo(300), actualDeparture: minutesAgo(80) }),
    );
    expect((trip.pay as Array<Record<string, unknown>>)[0]).toMatchObject({
      loaded: { miles: 100, amount: 100 },
      detention: { minutes: 60, amount: 60 },
      tonu: { amount: 0 },
      total: 200,
    });
    // A raise after dispatch doesn't reprice the trip; the trip's own rate still does.
    await ok(send(owner, "PATCH", `/v1/drivers/${driverId}`, { payRates: { loadedRatePerMile: 2 } }));
    trip = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect((trip.pay as Array<Record<string, unknown>>)[0]).toMatchObject({
      rates: { loadedRatePerMile: { value: 1, source: "driver" } },
      loaded: { amount: 100 },
    });
    trip = await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { payRates: { loadedRatePerMile: 1.5 } }));
    expect((trip.pay as Array<Record<string, unknown>>)[0]).toMatchObject({
      rates: { loadedRatePerMile: { value: 1.5, source: "trip" } },
      loaded: { amount: 150 },
    });
    await ok(send(owner, "PATCH", `/v1/drivers/${driverId}`, { payRates: { loadedRatePerMile: 1 } }));
    trip = await ok(stop(owner, trip, 2, { actualArrival: minutesAgo(30), actualDeparture: minutesAgo(20) }));
    // A TONU pays the flat, deadhead and the wait; no loaded miles. Five
    // minutes late is within the grace.
    const l = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(105) },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2099-12-07T09:00" },
      ],
    });
    let tonu = await ok(
      send(owner, "POST", "/v1/trips", {
        truckId: (await rig([])).truck.id,
        driverId,
        loadedMiles: 810,
        deadheadMiles: 40,
        stops: stopsOf(l).map((x) => ({ loadStopId: x.id })),
      }),
      201,
    );
    tonu = await ok(send(owner, "PUT", `/v1/trips/${tonu.id}/dispatch`));
    tonu = await ok(stop(owner, tonu, 0, { actualArrival: minutesAgo(100) }));
    tonu = await ok(
      send(owner, "PUT", `/v1/trips/${tonu.id}/cancellation`, { reason: "tonu", releasedAt: minutesAgo(10) }),
    );
    expect((tonu.pay as Array<Record<string, unknown>>)[0]).toMatchObject({
      loaded: { miles: 810, amount: 0 },
      deadhead: { miles: 40, amount: 40 },
      extraStops: { count: 0, amount: 0 },
      detention: { minutes: 30, amount: 30 },
      tonu: { amount: 150 },
      total: 220,
    });
    // An hour late, past the grace: no detention at that stop.
    const lateLoad = await newLoad({
      stops: [
        { type: "pickup", facilityId: fortWorth, appointmentStart: minutesAgo(160) },
        { type: "delivery", facilityId: fairburn, appointmentStart: "2099-12-07T09:00" },
      ],
    });
    let late = await ok(
      send(owner, "POST", "/v1/trips", {
        truckId: (await rig([])).truck.id,
        driverId: (await freshDriver()).id,
        payRates: { detentionRatePerHour: 60, freeDwellMinutes: 0, lateGraceMinutes: 15 },
        stops: stopsOf(lateLoad).map((x) => ({ loadStopId: x.id })),
      }),
      201,
    );
    late = await ok(send(owner, "PUT", `/v1/trips/${late.id}/dispatch`));
    late = await ok(
      stop(owner, late, 0, { actualArrival: minutesAgo(100), actualDeparture: minutesAgo(10) }),
    );
    expect((late.pay as Array<Record<string, unknown>>)[0]).toMatchObject({
      detention: { minutes: 0, amount: 0 },
    });
    // With no grace set, a late stop's detention is unknown until the rate is.
    late = await ok(send(owner, "PATCH", `/v1/trips/${late.id}`, { payRates: { lateGraceMinutes: null } }));
    expect((late.pay as Array<Record<string, unknown>>)[0]).toMatchObject({
      detention: { minutes: null, amount: null },
      total: null,
    });
  });

  it("deletes a trip never dispatched, but not one another trip follows", async () => {
    const a = await ok(send(dispatcher, "POST", "/v1/trips", {}), 201);
    expect(a.status).toBe("planned");
    const b = await ok(send(dispatcher, "POST", "/v1/trips", { previousTripId: a.id }), 201);
    await refused(send(owner, "DELETE", `/v1/trips/${a.id}`), 409, "trip-in-use");
    await ok(send(owner, "DELETE", `/v1/trips/${b.id}`), 204);
    await ok(send(owner, "DELETE", `/v1/trips/${a.id}`), 204);
    // A driver on an open trip is not archived; once the trip is cancelled, they are.
    const fay = await ok(send(owner, "POST", "/v1/drivers", { name: "Fay" }), 201);
    const c = await ok(send(dispatcher, "POST", "/v1/trips", { driverId: fay.id }), 201);
    await refused(send(owner, "PATCH", `/v1/drivers/${fay.id}`, { archived: true }), 409, "driver-in-use");
    await ok(send(dispatcher, "PUT", `/v1/trips/${c.id}/cancellation`, { reason: "weather" }));
    await ok(send(owner, "PATCH", `/v1/drivers/${fay.id}`, { archived: true }));
    const gone = await t.db
      .select()
      .from(events)
      .where(and(eq(events.entityId, a.id), eq(events.type, "trip.deleted")));
    expect(gone).toHaveLength(1);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/trips");
  await expectPages(t.app, owner, "/v1/trips?order=newest&q=tr");
  await expectPages(t.app, driverUser, "/v1/trips");
});
