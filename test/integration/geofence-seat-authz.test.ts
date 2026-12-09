import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { job, position, principal, trip as tripTable } from "../../src/db/schema/index.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { GEOFENCE_JOB, geofenceHandler, judgeTrip } from "../../src/positions/geofence.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { accessTokenFor } from "../helpers/tokens.js";

// A driver who is not the trip's driver or co-driver must not be able to fill
// stop times, change detention, deliver the trip, or dispatch the next trip
// by reporting positions for a truck they used to sit in. These assertions
// describe that rule. They fail while the geofence still trusts every stored
// point for the truck.

const PLACEHOLDER = "placeholder-not-a-secret";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type StopRec = { id: string; position: number; [k: string]: unknown };

const PICKUP = { lat: 35.1, lng: -90.0 };
const DELIVERY = { lat: 36.16, lng: -86.78 };

let t: TestApp;
let runner: JobRunner;
let owner: H;
let customerId: string;
let pickupFacility: string;
let deliveryFacility: string;
let n = 0;

beforeAll(async () => {
  t = await testApp({ GEOFENCE_DWELL_SECONDS: "120" });
  runner = createJobRunner({
    db: t.db,
    handlers: [geofenceHandler(t.db, t.config.positions)],
  });
  await createUser(t, { username: "gf-owner", password: PLACEHOLDER, roles: ["owner"] });
  owner = (await accessTokenFor(t, "gf-owner")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Geofence Shipper" }), 201)).id;
  const place = async (name: string, at: { lat: number; lng: number }, geofenceRadiusMeters: number) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "X", state: "TN" },
          ...at,
          timezone: "America/Chicago",
          geofenceRadiusMeters,
        }),
        201,
      )
    ).id as string;
  pickupFacility = await place("Geofence pickup", PICKUP, 400);
  deliveryFacility = await place("Geofence delivery", DELIVERY, 800);
});

afterEach(async () => {
  await drain();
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
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);
const near = (at: { lat: number; lng: number }, meters = 0) => ({
  lat: at.lat + meters / 111_320,
  lng: at.lng,
});
const drain = async () => {
  while (await runner.runOnce()) {}
};

// Two points inside the fence, then two outside, `stepMin` apart. The first
// pair lasts the dwell time, and so does the second.
function dwell(
  place: { lat: number; lng: number },
  startMinAgo: number,
  stepMin = 10,
): Array<{ at: Date; lat: number; lng: number }> {
  const inside = near(place, 40);
  const outside = near(place, 3_000);
  return [0, 1, 2, 3].map((i) => ({
    at: minutesAgo(startMinAgo - i * stepMin),
    ...(i < 2 ? inside : outside),
  }));
}

const sendPoints = (h: H, points: Array<{ at: Date; lat: number; lng: number; truckId?: string }>) =>
  send(h, "POST", "/v1/positions", {
    positions: points.map((p) => ({
      recordedAt: p.at.toISOString(),
      lat: p.lat,
      lng: p.lng,
      ...(p.truckId ? { truckId: p.truckId } : {}),
    })),
  });

async function driverAccount(name: string) {
  const username = `gf-${name}-${++n}`;
  await createUser(t, { username, password: PLACEHOLDER, roles: ["driver"] });
  const [row] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, username));
  const profile = await ok(send(owner, "POST", "/v1/drivers", { name: username, principalId: row?.id }), 201);
  return { id: profile.id as string, headers: (await accessTokenFor(t, username)).headers };
}

async function roster(truckId: string, driverIds: string[], at: Date) {
  await ok(send(owner, "PUT", `/v1/trucks/${truckId}/roster`, { driverIds, effectiveAt: at.toISOString() }));
}

async function makeTruck() {
  return ok(send(owner, "POST", "/v1/trucks", { unitNumber: `GF-${++n}` }), 201);
}

function chicagoLocal(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

async function makeLoad(appointmentAt?: Date) {
  const appointment = appointmentAt ? chicagoLocal(appointmentAt) : "2026-12-20T08:00";
  return ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickupFacility, appointmentStart: appointment },
        { type: "delivery", facilityId: deliveryFacility, appointmentStart: appointment },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
}

// A trip dispatched `dispatchedMinAgo` minutes ago, so later points can fall
// after dispatch and still inside a backdated seat.
async function dispatchedTrip(input: {
  truckId: string;
  driverId: string;
  coDriverId?: string;
  previousTripId?: string;
  dispatchedMinAgo: number;
  pay?: boolean;
  appointmentAt?: Date;
}) {
  const load = await makeLoad(input.appointmentAt);
  const created = await ok(
    send(owner, "POST", "/v1/trips", {
      truckId: input.truckId,
      driverId: input.driverId,
      ...(input.coDriverId ? { coDriverId: input.coDriverId } : {}),
      ...(input.previousTripId ? { previousTripId: input.previousTripId } : {}),
      ...(input.pay
        ? { payRates: { detentionRatePerHour: 60, freeDwellMinutes: 0, lateGraceMinutes: 60 } }
        : {}),
      stops: stopsOf(load).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(owner, "PUT", `/v1/trips/${created.id}/dispatch`));
  await t.db
    .update(tripTable)
    .set({ dispatchedAt: minutesAgo(input.dispatchedMinAgo) })
    .where(eq(tripTable.id, created.id));
  return ok(send(owner, "GET", `/v1/trips/${created.id}`));
}

async function geofenceJobs(tripId: string) {
  const rows = await t.db
    .select({ payload: job.payload, status: job.status })
    .from(job)
    .where(eq(job.kind, GEOFENCE_JOB));
  return rows.filter((r) => (r.payload as { tripId?: string }).tripId === tripId);
}

async function pointsOf(driverId: string) {
  return t.db
    .select({
      truckId: position.truckId,
      driverId: position.driverId,
      source: position.source,
      recordedAt: position.recordedAt,
    })
    .from(position)
    .where(eq(position.driverId, driverId));
}

function outcome(trip: Rec) {
  const stops = stopsOf(trip);
  const pay = (
    trip.pay as Array<{ driverId: string; detention: { minutes: number | null; amount: number | null } }>
  )[0];
  return {
    status: trip.status,
    arrival: stops[0]?.actualArrival ?? null,
    departure: stops[0]?.actualDeparture ?? null,
    deliveryArrival: stops[1]?.actualArrival ?? null,
    detention: pay?.detention ?? null,
  };
}

describe("geofence seat authorization", () => {
  it("does not let a former occupant set stop times from seat-history positions", async () => {
    const assigned = await driverAccount("assigned");
    const former = await driverAccount("former");
    const truck = await makeTruck();
    // The former driver sat in the truck after this trip was dispatched, then
    // left the seat. They were never this trip's driver.
    await roster(truck.id, [former.id], minutesAgo(180));
    await roster(truck.id, [], minutesAgo(25));
    await roster(truck.id, [assigned.id], minutesAgo(20));
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: assigned.id,
      dispatchedMinAgo: 160,
    });
    const pickupId = stopsOf(trip)[0]?.id as string;
    await refused(
      send(former.headers, "PATCH", `/v1/trips/${trip.id}/stops/${pickupId}`, {
        actualArrival: minutesAgo(150).toISOString(),
      }),
      404,
      "not-found",
    );

    const trace = dwell(PICKUP, 150);
    expect(await ok(sendPoints(former.headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    const stored = await pointsOf(former.id);
    expect(stored).toHaveLength(trace.length);
    expect(
      stored.every((p) => p.truckId === truck.id && p.source === "driver" && p.driverId === former.id),
    ).toBe(true);

    const queued = await geofenceJobs(trip.id);
    // The job body, not only the queue: a check that runs when the batch is
    // accepted and is not repeated against the trip's drivers when the times
    // are written still fills the stop.
    await judgeTrip(t.db, t.config.positions, trip.id);
    await drain();
    const after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect({ queued: queued.length, ...outcome(after) }).toEqual({
      queued: 0,
      status: "dispatched",
      arrival: null,
      departure: null,
      deliveryArrival: null,
      detention: { minutes: 0, amount: 0 },
    });
  });

  it("does not apply points after the reporter is taken off the trip, even if the job was already queued", async () => {
    const reporter = await driverAccount("reporter");
    const replacement = await driverAccount("replacement");
    const truck = await makeTruck();
    await roster(truck.id, [reporter.id], minutesAgo(180));
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: reporter.id,
      dispatchedMinAgo: 160,
    });
    const trace = dwell(PICKUP, 150);
    expect(await ok(sendPoints(reporter.headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    // Accepted while they were the assigned driver, which is allowed to queue
    // the job. The write happens later, and by then they are not on the trip.
    expect(await geofenceJobs(trip.id)).toHaveLength(1);
    await ok(send(owner, "PATCH", `/v1/trips/${trip.id}`, { driverId: replacement.id }));
    await drain();
    const after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(outcome(after)).toEqual({
      status: "dispatched",
      arrival: null,
      departure: null,
      deliveryArrival: null,
      detention: { minutes: 0, amount: 0 },
    });
    expect((after.drivers as Array<{ id: string }>).map((d) => d.id)).toEqual([replacement.id]);
  });

  it("does not let stored points from a former occupant complete a dwell when a device point queues the job", async () => {
    const assigned = await driverAccount("kept");
    const former = await driverAccount("left");
    const truck = await makeTruck();
    await roster(truck.id, [former.id], minutesAgo(180));
    await roster(truck.id, [assigned.id], minutesAgo(25));
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: assigned.id,
      dispatchedMinAgo: 160,
    });
    const trace = dwell(PICKUP, 150);
    expect(await ok(sendPoints(former.headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    expect((await pointsOf(former.id)).every((p) => p.truckId === truck.id)).toBe(true);

    const device = await enrol(t, owner, { truckId: truck.id, name: `Tablet ${n}` });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    // One device point is inside the fence but cannot, by itself, satisfy the
    // dwell. It may queue the job. The former occupant's points must not be
    // what the job then treats as the truck's stay.
    expect(await ok(sendPoints(headers, [{ at: minutesAgo(10), ...near(PICKUP, 30) }]))).toMatchObject({
      accepted: 1,
    });
    await drain();
    const after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(after)[0]).toMatchObject({
      actualArrival: null,
      actualDeparture: null,
      arrivalSource: null,
    });
    expect(after.status).toBe("dispatched");
  });

  it("does not deliver the trip, dispatch the next one, or add detention from a former occupant's trace", async () => {
    const assigned = await driverAccount("paid");
    const former = await driverAccount("forger");
    const truck = await makeTruck();
    await roster(truck.id, [former.id], minutesAgo(180));
    await roster(truck.id, [], minutesAgo(20));
    await roster(truck.id, [assigned.id], minutesAgo(15));
    const appointmentAt = minutesAgo(155);
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: assigned.id,
      dispatchedMinAgo: 170,
      pay: true,
      appointmentAt,
    });
    const followLoad = await makeLoad();
    const follow = await ok(
      send(owner, "POST", "/v1/trips", {
        truckId: truck.id,
        driverId: assigned.id,
        previousTripId: trip.id,
        stops: stopsOf(followLoad).map((s) => ({ loadStopId: s.id })),
      }),
      201,
    );
    expect(follow.status).toBe("assigned");

    const trace = [...dwell(PICKUP, 160), ...dwell(DELIVERY, 110)];
    expect(await ok(sendPoints(former.headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    expect((await pointsOf(former.id)).every((p) => p.truckId === truck.id && p.source === "driver")).toBe(
      true,
    );
    await judgeTrip(t.db, t.config.positions, trip.id);
    await drain();

    const after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    const next = await ok(send(owner, "GET", `/v1/trips/${follow.id}`));
    expect({ ...outcome(after), next: next.status }).toEqual({
      status: "dispatched",
      arrival: null,
      departure: null,
      deliveryArrival: null,
      detention: { minutes: 0, amount: 0 },
      next: "assigned",
    });
  });

  it("still fills times from the assigned driver, including after they leave the seat", async () => {
    const assigned = await driverAccount("still");
    const truck = await makeTruck();
    await roster(truck.id, [assigned.id], minutesAgo(180));
    await roster(truck.id, [], minutesAgo(20));
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: assigned.id,
      dispatchedMinAgo: 160,
    });
    const trace = dwell(PICKUP, 150);
    expect(await ok(sendPoints(assigned.headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    await drain();
    const after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(after)[0]).toMatchObject({ arrivalSource: "geofence", departureSource: "geofence" });
    expect(after.status).toBe("in_transit");
  });

  it("still fills times from the assigned co-driver", async () => {
    const assigned = await driverAccount("primary");
    const mate = await driverAccount("mate");
    const truck = await makeTruck();
    await roster(truck.id, [assigned.id, mate.id], minutesAgo(180));
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: assigned.id,
      coDriverId: mate.id,
      dispatchedMinAgo: 160,
    });
    const trace = dwell(PICKUP, 150);
    expect(await ok(sendPoints(mate.headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    expect((await pointsOf(mate.id)).every((p) => p.truckId === truck.id)).toBe(true);
    await drain();
    const after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(after)[0]).toMatchObject({ arrivalSource: "geofence", departureSource: "geofence" });
  });

  it("still fills times from the truck device and from a telematics integration", async () => {
    const assigned = await driverAccount("cab");
    const truck = await makeTruck();
    await roster(truck.id, [assigned.id], minutesAgo(10));
    const trip = await dispatchedTrip({
      truckId: truck.id,
      driverId: assigned.id,
      dispatchedMinAgo: 160,
    });
    const device = await enrol(t, owner, { truckId: truck.id, name: `Cab ${n}` });
    const { headers } = await unlock(t.app, device.device.id, device.secret);
    const trace = dwell(PICKUP, 150);
    expect(await ok(sendPoints(headers, trace))).toEqual({ accepted: trace.length, duplicates: 0 });
    await drain();
    let after = await ok(send(owner, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(after)[0]).toMatchObject({ arrivalSource: "geofence", departureSource: "geofence" });

    const other = await makeTruck();
    const otherDriver = await driverAccount("othercab");
    await roster(other.id, [otherDriver.id], minutesAgo(10));
    const second = await dispatchedTrip({
      truckId: other.id,
      driverId: otherDriver.id,
      dispatchedMinAgo: 160,
    });
    const username = `gf-telematics-${++n}`;
    await createUser(t, {
      username,
      password: PLACEHOLDER,
      roles: ["safety"],
      extraScopes: [SCOPE.positionsWrite],
    });
    const integration = (await accessTokenFor(t, username)).headers;
    expect(
      await ok(
        sendPoints(
          integration,
          dwell(PICKUP, 140).map((p) => ({ ...p, truckId: other.id })),
        ),
      ),
    ).toEqual({
      accepted: 4,
      duplicates: 0,
    });
    await drain();
    after = await ok(send(owner, "GET", `/v1/trips/${second.id}`));
    expect(stopsOf(after)[0]).toMatchObject({ arrivalSource: "geofence", departureSource: "geofence" });
  });
});
