import { desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SignedIn } from "../../src/core/auth/principal.js";
import { SCOPE } from "../../src/core/auth/scopes.js";
import { events, job, position, principal, trip as tripTable } from "../../src/db/schema/index.js";
import { lockFleet } from "../../src/fleet/common.js";
import { createJobRunner, type JobRunner } from "../../src/jobs/runner.js";
import { geofenceHandler } from "../../src/positions/geofence.js";
import { pruneHandler } from "../../src/positions/prune.js";
import { recordPositions } from "../../src/positions/store.js";
import { type TestApp, testApp } from "../helpers/app.js";
import { enrol, switchTabletsOn, unlock } from "../helpers/devices.js";
import { createUser } from "../helpers/fixtures.js";
import { expectPages } from "../helpers/pages.js";
import { accessTokenFor } from "../helpers/tokens.js";

const PASSWORD = "correct horse battery";
const PROBLEM = "https://olliefms.org/problems/";

type H = Record<string, string>;
type Rec = { id: string; [k: string]: unknown };
type StopRec = { id: string; position: number; [k: string]: unknown };

// The pickup's and the delivery's facility, about 380 km apart.
const PICKUP = { lat: 35.1, lng: -90.0 };
const DELIVERY = { lat: 36.16, lng: -86.78 };

let t: TestApp;
let runner: JobRunner;
let owner: H;
let dispatcher: H;
let driverUser: H;
let customerId: string;
let pickupFacility: string;
let deliveryFacility: string;
let dan: Rec;
let n = 0;

beforeAll(async () => {
  t = await testApp({ GEOFENCE_DWELL_SECONDS: "120" });
  await switchTabletsOn(t.db);
  runner = createJobRunner({
    db: t.db,
    handlers: [geofenceHandler(t.db, t.config.positions), pruneHandler(t.db, t.config.positions)],
  });
  await createUser(t, { username: "po-owner", password: PASSWORD, roles: ["owner"] });
  await createUser(t, { username: "po-dispatcher", password: PASSWORD, roles: ["dispatcher"] });
  await createUser(t, { username: "po-driver", password: PASSWORD, roles: ["driver"] });
  owner = (await accessTokenFor(t, "po-owner")).headers;
  dispatcher = (await accessTokenFor(t, "po-dispatcher")).headers;
  customerId = (await ok(send(owner, "POST", "/v1/customers", { name: "Shipper Co" }), 201)).id;
  const place = async (name: string, at: { lat: number; lng: number }, extra: Record<string, unknown> = {}) =>
    (
      await ok(
        send(owner, "POST", "/v1/facilities", {
          name,
          address: { line1: "1 Main St", city: "X", state: "TN" },
          ...at,
          timezone: "America/Chicago",
          ...extra,
        }),
        201,
      )
    ).id;
  pickupFacility = await place("Memphis DC", PICKUP);
  deliveryFacility = await place("Nashville DC", DELIVERY, { geofenceRadiusMeters: 800 });
  const [driverPrincipal] = await t.db
    .select({ id: principal.id })
    .from(principal)
    .where(eq(principal.username, "po-driver"));
  dan = await ok(send(owner, "POST", "/v1/drivers", { name: "Dan", principalId: driverPrincipal?.id }), 201);
  driverUser = (await accessTokenFor(t, "po-driver")).headers;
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
// A point about `meters` north of a place.
const near = (at: { lat: number; lng: number }, meters = 0) => ({
  lat: at.lat + meters / 111_320,
  lng: at.lng,
});
const drain = async () => {
  while (await runner.runOnce()) {}
};

// A dispatched trip from the pickup to the delivery, its truck with Dan or a
// fresh driver seated, and the truck's device signed in.
async function dispatchedTrip(driverId?: string) {
  n += 1;
  const crew = driverId ?? (await ok(send(owner, "POST", "/v1/drivers", { name: `D ${n}` }), 201)).id;
  const truck = await ok(send(owner, "POST", "/v1/trucks", { unitNumber: `P-${n}` }), 201);
  await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [crew] }));
  const load = await ok(
    send(owner, "POST", "/v1/loads", {
      customerId,
      stops: [
        { type: "pickup", facilityId: pickupFacility, appointmentStart: "2026-12-01T08:00" },
        { type: "delivery", facilityId: deliveryFacility, appointmentStart: "2026-12-01T09:00" },
      ],
      rateItems: [{ type: "linehaul", amount: 1000 }],
    }),
    201,
  );
  const created = await ok(
    send(dispatcher, "POST", "/v1/trips", {
      truckId: truck.id,
      stops: stopsOf(load).map((s) => ({ loadStopId: s.id })),
    }),
    201,
  );
  await ok(send(dispatcher, "PUT", `/v1/trips/${created.id}/dispatch`));
  // Dispatched two hours ago, so the points below fall after it.
  await t.db
    .update(tripTable)
    .set({ dispatchedAt: minutesAgo(120) })
    .where(eq(tripTable.id, created.id));
  const trip = await ok(send(dispatcher, "GET", `/v1/trips/${created.id}`));
  const device = await enrol(t, owner, { truckId: truck.id, name: `Tablet ${n}` });
  const { headers } = await unlock(t.app, device.device.id, device.secret);
  return { trip, truck, device: headers, driverId: crew };
}

const sendPoints = (h: H, points: Array<{ at: Date; lat: number; lng: number }>) =>
  send(h, "POST", "/v1/positions", {
    positions: points.map((p) => ({ recordedAt: p.at.toISOString(), lat: p.lat, lng: p.lng })),
  });

describe("provisional facility time zone", () => {
  it("takes the state's one zone until coordinates give one, and none for a split state", async () => {
    const f = await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "New shipper",
        address: { line1: "1 A St", city: "Denver", state: "co" },
      }),
      201,
    );
    expect(f).toMatchObject({
      timezone: "America/Denver",
      timezoneSource: "state",
      geofenceRadiusMeters: null,
    });
    const moved = await ok(
      send(owner, "PATCH", `/v1/facilities/${f.id}`, {
        address: { line1: "1 A St", city: "El Paso", state: "TX" },
      }),
    );
    expect(moved).toMatchObject({ timezone: null, timezoneSource: null });
    const placed = await ok(send(owner, "PATCH", `/v1/facilities/${f.id}`, { lat: 31.76, lng: -106.49 }));
    expect(placed).toMatchObject({ timezone: "America/Denver", timezoneSource: "coordinates" });
    // A load stop can use a facility in a one-zone state before it is geocoded.
    const fresh = await ok(
      send(owner, "POST", "/v1/facilities", {
        name: "Atlanta new",
        address: { line1: "2 B St", city: "Atlanta", state: "GA" },
      }),
      201,
    );
    await ok(
      send(owner, "POST", "/v1/loads", {
        customerId,
        stops: [{ type: "pickup", facilityId: fresh.id, appointmentStart: "2026-12-10T08:00" }],
      }),
      201,
    );
    await refused(
      send(owner, "PATCH", `/v1/facilities/${f.id}`, { geofenceRadiusMeters: 10 }),
      400,
      "validation",
    );
  });
});

describe("positions", () => {
  it("takes a device's batch, ignores repeats, and refuses points it may not name", async () => {
    const { truck, device } = await dispatchedTrip();
    const points = [
      { at: minutesAgo(30), ...near(PICKUP, 50_000) },
      { at: minutesAgo(29), ...near(PICKUP, 49_000) },
    ];
    expect(await ok(sendPoints(device, points))).toEqual({ accepted: 2, duplicates: 0 });
    expect(await ok(sendPoints(device, points))).toEqual({ accepted: 0, duplicates: 2 });
    await refused(
      send(device, "POST", "/v1/positions", {
        positions: [{ recordedAt: minutesAgo(1).toISOString(), lat: 35, lng: -90, truckId: truck.id }],
      }),
      422,
      "position-subject",
    );
    await refused(
      send(device, "POST", "/v1/positions", {
        positions: [{ recordedAt: new Date(Date.now() + 3600_000).toISOString(), lat: 35, lng: -90 }],
      }),
      400,
      "validation",
    );
    await refused(
      send(device, "POST", "/v1/positions", {
        positions: [{ recordedAt: minutesAgo(1).toISOString(), lat: 0, lng: 0 }],
      }),
      400,
      "validation",
    );
    // The office reads the history and the latest point; a device reads neither.
    const history = await ok(send(dispatcher, "GET", `/v1/positions?truckId=${truck.id}&limit=1`));
    expect((history.items as Rec[]).map((p) => p.source)).toEqual(["device"]);
    const rest = await ok(
      send(dispatcher, "GET", `/v1/positions?truckId=${truck.id}&cursor=${history.nextCursor as string}`),
    );
    expect(rest.items as Rec[]).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
    const latest = await ok(send(dispatcher, "GET", `/v1/positions/latest?truckId=${truck.id}`));
    expect(latest.items).toMatchObject([{ truck: { id: truck.id }, position: { truckId: truck.id } }]);
    await refused(send(device, "GET", `/v1/positions?truckId=${truck.id}`), 403, "insufficient_scope");
  });

  it("credits a driver's own points to the truck they sat in", async () => {
    const { truck, trip } = await dispatchedTrip(dan.id);
    const res = await ok(sendPoints(driverUser, [{ at: new Date(), ...near(PICKUP, 20_000) }]));
    expect(res.accepted).toBe(1);
    const [row] = await t.db
      .select()
      .from(position)
      .where(eq(position.driverId, dan.id))
      .orderBy(desc(position.id));
    expect(row).toMatchObject({ source: "driver", truckId: truck.id });
    // The owner has no driver profile to report for.
    await refused(sendPoints(owner, [{ at: minutesAgo(1), ...near(PICKUP) }]), 422, "position-subject");
    // Free Dan for the next trip.
    await ok(send(dispatcher, "DELETE", `/v1/trips/${trip.id}/dispatch`));
    await ok(send(owner, "PUT", `/v1/trucks/${truck.id}/roster`, { driverIds: [] }));
  });

  it("takes an integration's points for the trucks it names, and refuses an unknown one", async () => {
    const { truck } = await dispatchedTrip();
    const [someone] = await t.db
      .select({ id: principal.id })
      .from(principal)
      .where(eq(principal.username, "po-owner"));
    const actor = {
      kind: "token",
      principalId: someone?.id as string,
      label: "service",
      scopes: [SCOPE.positionsWrite],
    } as unknown as SignedIn;
    const at = minutesAgo(2);
    const recorded = await t.db.transaction((tx) =>
      recordPositions(
        tx,
        actor,
        "integration",
        [{ recordedAt: at, ...near(PICKUP, 9_000), truckId: truck.id, driverId: null }],
        t.config.positions,
      ),
    );
    expect(recorded.accepted).toBe(1);
    await expect(
      t.db.transaction((tx) =>
        recordPositions(
          tx,
          actor,
          "integration",
          [
            {
              recordedAt: at,
              lat: 35,
              lng: -90,
              truckId: "00000000-0000-7000-8000-000000000000",
              driverId: null,
            },
          ],
          t.config.positions,
        ),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("prunes positions older than the retention", async () => {
    const { device, truck } = await dispatchedTrip();
    await ok(sendPoints(device, [{ at: minutesAgo(5), ...near(PICKUP, 30_000) }]));
    await t.db
      .update(position)
      .set({ recordedAt: minutesAgo(200 * 24 * 60) })
      .where(eq(position.truckId, truck.id));
    await ok(sendPoints(device, [{ at: minutesAgo(4), ...near(PICKUP, 30_000) }]));
    await pruneHandler(t.db, t.config.positions).run({}, {} as never);
    const left = await t.db.select().from(position).where(eq(position.truckId, truck.id));
    expect(left).toHaveLength(1);
  });
});

describe("geofence", () => {
  it("records arrival and departure at the times the truck entered and left, then the next stop", async () => {
    const { trip, device } = await dispatchedTrip();
    const entered = minutesAgo(55);
    const left = minutesAgo(30);
    await ok(
      sendPoints(device, [
        { at: minutesAgo(60), ...near(PICKUP, 5_000) },
        { at: entered, ...near(PICKUP, 100) },
        // One minute in: not yet the dwell time.
        { at: minutesAgo(54), ...near(PICKUP, 80) },
      ]),
    );
    await drain();
    let now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(now)[0]?.actualArrival).toBeNull();
    await ok(
      sendPoints(device, [
        { at: minutesAgo(52), ...near(PICKUP, 90) },
        // Jitter at the edge does not end the stay.
        { at: minutesAgo(40), ...near(PICKUP, 430) },
        { at: left, ...near(PICKUP, 3_000) },
        { at: minutesAgo(27), ...near(PICKUP, 6_000) },
      ]),
    );
    await drain();
    now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    const [pickup, delivery] = stopsOf(now);
    // Shown to the second.
    expect(Math.abs(new Date(pickup?.actualArrival as string).getTime() - entered.getTime())).toBeLessThan(
      1000,
    );
    expect(Math.abs(new Date(pickup?.actualDeparture as string).getTime() - left.getTime())).toBeLessThan(
      1000,
    );
    expect(pickup).toMatchObject({ arrivalSource: "geofence", departureSource: "geofence" });
    expect(now.status).toBe("in_transit");
    // A backlog sent late reaches the delivery too (its radius is 800 m).
    await ok(
      sendPoints(device, [
        { at: minutesAgo(10), ...near(DELIVERY, 700) },
        { at: minutesAgo(5), ...near(DELIVERY, 100) },
      ]),
    );
    await drain();
    now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(now)[1]).toMatchObject({ arrivalSource: "geofence", actualDeparture: null });
    expect(delivery?.id).toBe(stopsOf(now)[1]?.id);
    const [last] = await t.db
      .select({ actorKind: events.actorKind, payload: events.payload })
      .from(events)
      .where(eq(events.entityId, trip.id))
      .orderBy(desc(events.id))
      .limit(1);
    expect(last).toMatchObject({ actorKind: "system", payload: { source: "geofence" } });
  });

  it("never overwrites a person's time, and stays off a stop whose time a person cleared", async () => {
    const { trip, device } = await dispatchedTrip();
    const pickupId = stopsOf(trip)[0]?.id;
    await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${pickupId}`, {
        actualArrival: minutesAgo(45).toISOString(),
      }),
    );
    await ok(
      sendPoints(device, [
        { at: minutesAgo(50), ...near(PICKUP, 50) },
        { at: minutesAgo(40), ...near(PICKUP, 50) },
      ]),
    );
    await drain();
    let now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(now)[0]).toMatchObject({ arrivalSource: "manual", actualDeparture: null });
    now = await ok(
      send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${pickupId}`, { actualArrival: null }),
    );
    expect(stopsOf(now)[0]).toMatchObject({ geofencePaused: true, arrivalSource: null });
    await ok(sendPoints(device, [{ at: minutesAgo(30), ...near(PICKUP, 40) }]));
    await drain();
    now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(now)[0]?.actualArrival).toBeNull();
    // A driver can't turn it back on; the office can.
    await refused(
      send(device, "PATCH", `/v1/trips/${trip.id}/stops/${pickupId}`, { geofencePaused: false }),
      403,
      "insufficient_scope",
    );
    await ok(send(dispatcher, "PATCH", `/v1/trips/${trip.id}/stops/${pickupId}`, { geofencePaused: false }));
    await ok(sendPoints(device, [{ at: minutesAgo(20), ...near(PICKUP, 40) }]));
    await drain();
    now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    expect(stopsOf(now)[0]).toMatchObject({ arrivalSource: "geofence", geofencePaused: false });
  });
});

describe("floods", () => {
  const base = Math.floor(Date.now() / 1000) * 1000 - 600_000;
  const at = (seconds: number) => new Date(base + seconds * 1000);
  const points = (...seconds: number[]) => seconds.map((s) => ({ at: at(s), ...near(PICKUP, 50_000 + s) }));

  it("thins a sender's points to one every five seconds, in a batch and across batches", async () => {
    const { device, truck } = await dispatchedTrip();
    expect(await ok(sendPoints(device, points(0, 1, 2, 5, 7, 9, 10)))).toEqual({
      accepted: 3,
      duplicates: 4,
    });
    expect(await ok(sendPoints(device, points(3, 8, 14, 15)))).toEqual({ accepted: 1, duplicates: 3 });
    // Late points still fill a gap, and another sender is judged alone.
    expect(await ok(sendPoints(device, points(-20, -1)))).toEqual({ accepted: 1, duplicates: 1 });
    const other = await dispatchedTrip();
    expect(await ok(sendPoints(other.device, points(1)))).toEqual({ accepted: 1, duplicates: 0 });
    const kept = await ok(send(dispatcher, "GET", `/v1/positions?truckId=${truck.id}`));
    expect((kept.items as Rec[]).map((p) => new Date(p.recordedAt as string).getTime())).toEqual(
      [-20, 0, 5, 10, 15].map((s) => at(s).getTime()),
    );
    // Batches sent at once don't slip past one another.
    const { device: racer } = await dispatchedTrip();
    const got = await Promise.all([0, 1, 2, 3].map((s) => ok(sendPoints(racer, points(s)))));
    expect(got.reduce((sum, r) => sum + (r.accepted as unknown as number), 0)).toBe(1);
  });

  it("keeps every truck of an integration's batch, and the point that read the odometer", async () => {
    const [a, b] = [await dispatchedTrip(), await dispatchedTrip()];
    const [who] = await t.db.select().from(principal).where(eq(principal.username, "po-owner"));
    const actor = { principalId: who?.id } as SignedIn;
    const point = (truckId: string, s: number, odometerMiles?: number) => ({
      recordedAt: at(s),
      ...near(PICKUP, 9_000),
      truckId,
      driverId: null,
      odometerMiles,
    });
    for (const start of [-120, -60, 0]) {
      const batch = [
        point(a.truck.id, start),
        ...[0, 1, 2, 3, 4].map((s) => point(b.truck.id, start + s, s === 1 ? 100 : undefined)),
      ];
      const r = await t.db.transaction((tx) =>
        recordPositions(tx, actor, "integration", batch, t.config.positions),
      );
      expect(r).toMatchObject({ accepted: 2, duplicates: 4 });
      expect(r.points.map((p) => p.recordedAt.getTime()).sort()).toEqual(
        [at(start), at(start + 1)].map((d) => d.getTime()),
      );
    }
  });

  it("keeps an odometer reading sent just after a stored point without one", async () => {
    const { device } = await dispatchedTrip();
    const post = (s: number, odometerMiles?: number) =>
      ok(
        send(device, "POST", "/v1/positions", {
          positions: [{ recordedAt: at(s).toISOString(), lat: 35, lng: -90, odometerMiles }],
        }),
      );
    expect(await post(0)).toMatchObject({ accepted: 1 });
    expect(await post(1, 5000)).toMatchObject({ accepted: 1 });
    expect(await post(2, 5000)).toMatchObject({ accepted: 0 });
  });

  it("tells the office of a late stop once an hour, however its ETA moves", async () => {
    const { trip, device } = await dispatchedTrip();
    const stop = stopsOf(trip)[0]?.id;
    const set = (eta: Date) =>
      ok(send(device, "PATCH", `/v1/trips/${trip.id}/stops/${stop}`, { eta: eta.toISOString() }));
    const raised = async () =>
      (await t.db.select().from(job).where(eq(job.kind, "notifications.fanout"))).filter((j) =>
        JSON.stringify(j.payload).includes("stop.running_late"),
      ).length;
    const before = await raised();
    const [late, early] = [new Date(Date.now() + 3600_000), new Date("2026-12-01T08:00:00Z")];
    for (let i = 0; i < 3; i++) {
      await set(late);
      await set(early);
    }
    expect((await raised()) - before).toBe(1);
    await t.db.execute(
      sql`update trip_stop set late_notified_at = late_notified_at - interval '1 hour' where id = ${stop}`,
    );
    await set(late);
    expect((await raised()) - before).toBe(2);
  });

  it("takes thirty defects an hour from one device", async () => {
    const { truck, device } = await dispatchedTrip();
    const report = () =>
      send(device, "POST", "/v1/me/defects", { truckId: truck.id, category: "other", description: "Rattle" });
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await report()).status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(30);
    expect(statuses.at(-1)).toBe(429);
  });

  it("refuses a device past its points an hour, and takes them later", async () => {
    const { device } = await dispatchedTrip();
    const before = t.config.positions.hourlyLimit;
    t.config.positions.hourlyLimit = 3;
    try {
      await ok(sendPoints(device, points(0, 10, 20)));
      const res = await sendPoints(device, points(30));
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(3500);
      await t.db.execute(sql`update position set received_at = received_at - interval '1 hour'`);
      expect(await ok(sendPoints(device, points(30)))).toEqual({ accepted: 1, duplicates: 0 });
    } finally {
      t.config.positions.hourlyLimit = before;
    }
  });

  it("takes ten check calls on a trip from one caller in ten minutes", async () => {
    const { trip, device } = await dispatchedTrip();
    const call = (h: H) => send(h, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "issue" });
    const statuses = (await Promise.all(Array.from({ length: 12 }, () => call(device)))).map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(10);
    const refusedCall = await call(device);
    expect(refusedCall.status).toBe(429);
    expect(Number(refusedCall.headers.get("retry-after"))).toBeGreaterThan(500);
    // The office still can.
    await ok(call(dispatcher), 201);
    await t.db.execute(sql`update check_call set created_at = created_at - interval '10 minutes'`);
    await ok(call(device), 201);
  });

  it("a stop write on a trip out of reach never waits for the fleet's writers", async () => {
    const { trip } = await dispatchedTrip();
    const other = await dispatchedTrip();
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    let taken = () => {};
    const locked = new Promise<void>((r) => {
      taken = r;
    });
    const writer = t.db.transaction(async (tx) => {
      await lockFleet(tx);
      taken();
      await held;
    });
    await locked;
    const stop = stopsOf(trip)[0]?.id;
    const eta = new Date(Date.now() + 3600_000).toISOString();
    const [patch, call] = await Promise.race([
      Promise.all([
        send(other.device, "PATCH", `/v1/trips/${trip.id}/stops/${stop}`, { eta }),
        send(other.device, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route", eta }),
      ]),
      new Promise<[undefined, undefined]>((r) => setTimeout(() => r([undefined, undefined]), 5000)),
    ]);
    release();
    await writer;
    expect([patch?.status, call?.status]).toEqual([404, 404]);
  });
});

describe("check calls", () => {
  it("records a device's check call with an ETA written to the next stop, and shows it to the trip's readers", async () => {
    const { trip, device, driverId } = await dispatchedTrip(dan.id);
    const eta = new Date(Date.now() + 3 * 3600_000);
    const call = await ok(
      send(device, "POST", `/v1/trips/${trip.id}/check-calls`, {
        status: "delayed",
        delayReason: "traffic",
        location: "I-40 mile 12",
        lat: 35.2,
        lng: -89.9,
        eta: eta.toISOString(),
        temperature: { unit: "F", setpoint: 34, return: 36.5 },
      }),
      201,
    );
    expect(call).toMatchObject({
      tripId: trip.id,
      tripStopId: stopsOf(trip)[0]?.id,
      status: "delayed",
      delayReason: "traffic",
      temperature: { unit: "F", setpoint: 34, return: 36.5 },
      onBehalfOf: [driverId],
    });
    const now = await ok(send(dispatcher, "GET", `/v1/trips/${trip.id}`));
    // The pickup was due at 08:00 on Dec 1: an ETA after that is running late.
    expect(stopsOf(now)[0]?.runningLateMinutes).toBeGreaterThan(0);
    expect(Math.abs(new Date(stopsOf(now)[0]?.eta as string).getTime() - eta.getTime())).toBeLessThan(1000);
    // Dan reads it (his own trip) and records his own, which is his.
    const own = await ok(
      send(driverUser, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }),
      201,
    );
    expect(own.driverId).toBe(dan.id);
    const listed = await ok(send(driverUser, "GET", `/v1/check-calls?tripId=${trip.id}`));
    expect((listed.items as Rec[]).map((c) => c.id)).toEqual([call.id, own.id]);
    expect(await ok(send(dispatcher, "GET", `/v1/check-calls/${call.id}`))).toMatchObject({ id: call.id });
    const [ev] = await t.db
      .select({ type: events.type, payload: events.payload })
      .from(events)
      .where(eq(events.entityId, call.id));
    expect(ev).toMatchObject({ type: "check_call.created", payload: { tripId: trip.id, status: "delayed" } });
  });

  it("refuses a check call on a trip not under way, off the caller's trips, or with a bad driver", async () => {
    const { trip } = await dispatchedTrip();
    const other = await dispatchedTrip();
    await refused(
      send(other.device, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }),
      404,
      "not-found",
    );
    await refused(
      send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route", driverId: dan.id }),
      400,
      "validation",
    );
    await refused(
      send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, {
        status: "en_route",
        delayReason: "weather",
      }),
      400,
      "validation",
    );
    await ok(send(dispatcher, "DELETE", `/v1/trips/${trip.id}/dispatch`));
    await refused(
      send(dispatcher, "POST", `/v1/trips/${trip.id}/check-calls`, { status: "en_route" }),
      409,
      "trip-state",
    );
    // Another device can't read this trip's check calls either.
    const list = await ok(send(other.device, "GET", `/v1/check-calls?tripId=${trip.id}`));
    expect(list.items).toEqual([]);
  });
});

// After everything above, on the records it left.
it("opens its lists at any page and counts them", async () => {
  await expectPages(t.app, owner, "/v1/check-calls");
  await expectPages(t.app, driverUser, "/v1/check-calls");
});
